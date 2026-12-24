// What an application on Postgres through Hyperdrive relies on of Cloudflare and of the operator's Postgres (ADR-0065
// §10), probed against a REAL account and a REAL cluster.
//
// Opt-in, the convention of the other live suites: configure it and it runs, leave it unconfigured and it skips with a
// message saying what to set and what the run does.
//
//   FABRIKA_LIVE_CF_ACCOUNT_ID=<account id> FABRIKA_LIVE_CF_API_TOKEN=<an installation's account token> \
//   FABRIKA_LIVE_HYPERDRIVE_POSTGRES_URL=<the direct, non-pooler URL of a role with CREATEROLE, over TLS> \
//     bun test packages/provider-cloudflare/src/__tests__/hyperdrive.live.test.ts
//
// Optional: FABRIKA_LIVE_CF_API_TOKEN_WITHOUT_HYPERDRIVE, a token of the same account without "Hyperdrive Edit", checks
// that the list answers 403 to it.
//
// WHAT IT DOES TO THE ACCOUNT AND THE CLUSTER. Under one fresh run id it creates, and deletes again however the run ends:
// the application's schema and the environment's roles (`mig_…`, `dml_…`, `dm2_…`) in the cluster, and a second CREATEROLE
// role it rotates the provisioning credential to; two Hyperdrive configs
// (`fabrika-live-hd-<run>-…`); an R2 bucket; and a Worker built from `@fabrika/app`'s `cloudflare-postgres-fixture` by
// `fabrika app build --database=postgres`, bound as a deploy binds it (Hyperdrive, Smart Placement, the job object), on
// workers.dev. It touches nothing it did not create.
//
// WHAT IT VERIFIES. The Hyperdrive REST shapes the deploy uses (the paged list, POST, PUT by id, the read-back with caching
// disabled, the error answers), whether a write checks the origin, whether a PUT needs the whole body, the token
// permission; that the pinned wrangler deploys `hyperdrive` and `placement: { mode: 'smart' }`; the provisioning over
// TLS as a CREATEROLE role; and from inside the Worker: the runtime role's `search_path` across fresh pooled connections,
// a transaction over several awaits, `set_config(…, true)` leaving nothing behind, the lease fence's pid and the cancel by
// it, the application booting and its job object's startup repair writing to Postgres. Then the application itself, in
// workerd over postgres.js's `cf` build and real Hyperdrive: a relay request whose step writes and reads; a job the
// alarm runs to its end (a stand-in IAM in the Worker mints its token); and a job attempt held on a lock the test holds
// past its 5 s limit, which the runner's cancel stops on the backend Hyperdrive gave its transaction while the lock still
// holds. It prints the per-request client latency it measured, and separately the cost of the type query postgres.js
// sends on every new connection (`fetch_types`, kept on for porsager/postgres#1219). Last, it rotates the provisioning
// credential under the running Worker as deploys do (the other runtime slot, a PUT, the move recorded, and the
// retirement a later deploy makes on the production schedule, `RETIRE_STANDBY_AFTER_MS`, which keeps the run about 15
// minutes longer), probing the Worker throughout and expecting no failed probe, and prints how soon Hyperdrive connects
// as the new slot and how long the old slot keeps sessions. Then it removes an environment of its own name prefix (`fabrika-live-hdrm-`) whose Workers
// never existed, expecting its config deleted and a second removal to find it gone, and records whether Cloudflare
// deletes the config a deployed Worker binds.
//
// The token and both URLs are read here and passed to the clients only. They are never logged, never asserted on, and
// never in a message: a failed command prints its exit code and stderr, which wrangler writes without them.

import { CLOUDFLARE_DATABASE_BINDING } from '@fabrika/app/build'
import { parseEncodedArtifact } from '@fabrika/app/contract'
import {
	canonicalArtifactDigest,
	compileEndpointTable,
	contractWorkloads,
	ENDPOINT_HEADER,
	endpointDigest,
	FABRIKA_SUSPENDED,
	formatEndpointHeader,
	planEndpoint,
	workloadKeyVariable,
} from '@fabrika/auth-core'
import { FRAMEWORK_MIGRATION_BUNDLE, FRAMEWORK_MIGRATIONS } from '@fabrika/db/migrations'
import {
	type ApplicationRuntimeCredential,
	dropApplicationDatabase,
	environmentDatabaseRoles,
	loginSuffix,
	provisionApplicationDatabase,
	type ProvisionApplicationDatabaseInput,
	RETIRE_STANDBY_AFTER_MS,
	retireApplicationStandby,
} from '@fabrika/platform-node'
import { SQL } from 'bun'
import { describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import {
	deleteHyperdriveConfig,
	findHyperdriveConfig,
	hyperdriveConfigName,
	hyperdriveConfigs,
	hyperdriveConfigUser,
	PENDING_HYPERDRIVE_ID,
	SMART_PLACEMENT,
	writeHyperdriveConfig,
} from '../database'
import { removeEnvironment } from '../environment-removal'
import { MIN_PROVISIONING_PASSWORD_LENGTH } from '../provisioning-credential'
import { setWorkerSuspension } from '../suspension'
import { CF_API, cloudflareResult, type WorkerSecretsOptions } from '../worker-secrets'
import type { LiveWorkload } from './helpers/hyperdrive-live-iam'
import type { BindingExposure, HyperdriveProbeReport } from './helpers/hyperdrive-probe'

const ACCOUNT_VAR = 'FABRIKA_LIVE_CF_ACCOUNT_ID'
const TOKEN_VAR = 'FABRIKA_LIVE_CF_API_TOKEN'
const URL_VAR = 'FABRIKA_LIVE_HYPERDRIVE_POSTGRES_URL'
const NARROW_TOKEN_VAR = 'FABRIKA_LIVE_CF_API_TOKEN_WITHOUT_HYPERDRIVE'

function readLive(env: NodeJS.ProcessEnv) {
	const accountId = env[ACCOUNT_VAR]
	const apiToken = env[TOKEN_VAR]
	const provisioningUrl = env[URL_VAR]
	if (!accountId || !apiToken || !provisioningUrl) return null
	return { accountId, apiToken, provisioningUrl, narrowToken: env[NARROW_TOKEN_VAR] ?? '' }
}

const live = readLive(process.env)

export const skipReason = `skipped: set ${ACCOUNT_VAR}, ${TOKEN_VAR} (an account API token with Workers Scripts, R2 and Hyperdrive Edit) and `
	+ `${URL_VAR} (the direct, non-pooler URL of a Postgres role with CREATEROLE, with sslmode=require, verify-ca or verify-full and a `
	+ `password of at least ${MIN_PROVISIONING_PASSWORD_LENGTH} characters, as a deploy requires) to deploy a throwaway application on `
	+ 'Postgres through Hyperdrive — it creates a schema and roles, two Hyperdrive configs, an R2 bucket and a Worker, and deletes them again'

if (live === null) {
	console.warn(`hyperdrive.live.test.ts ${skipReason}`)
}

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 36 ** 4).toString(36)}`
const PREFIX = `fabrika-live-hd-${RUN}`
/** The application id: lower-case letters and digits, so its schema is `app_<id>`. */
const APP = `hdlive${RUN}`
/** The name prefix of the removal check's environment, `<prefix><RUN>-<APP>`; nothing else of the run carries it. */
const REMOVAL_PREFIX = 'fabrika-live-hdrm-'
const SCHEMA = `app_${APP}`
const ENVIRONMENT = 'live'
const STEP_MS = 120_000
const REPO = resolve(import.meta.dir, '..', '..', '..', '..')
const FIXTURE = join(REPO, 'packages', 'app', 'src', '__tests__', 'cloudflare-postgres-fixture')
const CLI = join(REPO, 'packages', 'cli', 'src', 'index.ts')
const WRANGLER = join(REPO, 'packages', 'provider-cloudflare', 'node_modules', '.bin', 'wrangler')
const PROBE = join(import.meta.dir, 'helpers', 'hyperdrive-probe.ts')
const LIVE_IAM = join(import.meta.dir, 'helpers', 'hyperdrive-live-iam.ts')
const ISSUER = 'https://iam.invalid'

const signal = (): AbortSignal => AbortSignal.timeout(STEP_MS)

/** The copy's own vocabulary: a fixed id, where the fixture derives one per process for its suites. */
const VOCABULARY = `import { defineVocabulary } from '@fabrika/app/contract'
export const CFPG_APP = '${APP}'
export const vocabulary = defineVocabulary({
	app: CFPG_APP,
	dimensions: { workspace: {}, note: { in: 'workspace' } },
	actions: { 'notes.read': 'Read notes', 'notes.write': 'Write notes', 'notes.ping': 'Ping the notes anyone may' },
	roles: { editor: { grants: ['notes.read', 'notes.write'] } },
})
`

/** One world for the whole isolate: the fixture registers one per test. */
const WORLD = `import { defineDeps } from '@fabrika/app/implement'
export interface CfpgWorld {
	readonly runs: { readonly job: string; readonly notes: number }[]
	hold?: () => Promise<void>
	inside?: () => Promise<void>
}
export const WORLD_VARIABLE = 'CFPG_WORLD'
const world: CfpgWorld = { runs: [] }
export const registerWorld = (_world: CfpgWorld): string => 'live'
export const cfpgDeps = defineDeps(() => world)
`

const APPLICATION = `import { serve } from '@fabrika/app/implement'
import { scoped } from '@fabrika/db'
import { contract } from '../fabrika.contract'
import { tables } from './db/tables'
import { cfpgDeps } from './world'
export default serve(contract, { database: scoped(tables), deps: cfpgDeps })
`

const CONFIG = `import { defineApp } from '@fabrika/provider-cloudflare'
export default defineApp({ id: '${APP}', database: { kind: 'postgres', provisioningSecret: 'LIVE_DATABASE_URL' } })
`

/**
 * The deployed module: the generated entry, with an IAM stand-in that mints the workload tokens of `workloads` (so a job
 * runs to its end) and one probe route, which answers only to the proxy secret.
 */
const liveEntry = (workloads: readonly LiveWorkload[]): string =>
	`import entry, { FabrikaApplication as JobObject, FabrikaService, FabrikaServiceEgress } from './fabrika/entry.generated'
import { bindingExposure, hyperdriveProbe } from ${JSON.stringify(PROBE)}
import { liveIam } from ${JSON.stringify(LIVE_IAM)}
const iam = liveIam(${JSON.stringify(ISSUER)}, ${JSON.stringify(`${APP}@${ENVIRONMENT}`)}, ${JSON.stringify(workloads)})
const withIam = (env) => ({ ...env, IAM: iam })
export class FabrikaApplication extends JobObject { constructor(state, env) { super(state, withIam(env)) } }
export { FabrikaService, FabrikaServiceEgress }
export default {
	async fetch(request, env, ctx) {
		if (new URL(request.url).pathname === '/__live/probe') {
			if (request.headers.get('x-live-probe') !== env.FABRIKA_PROXY_SECRET) return new Response(null, { status: 404 })
			return Response.json(await hyperdriveProbe(env.${CLOUDFLARE_DATABASE_BINDING}.connectionString, '${SCHEMA}'))
		}
		if (new URL(request.url).pathname === '/__live/exposure') {
			if (request.headers.get('x-live-probe') !== env.FABRIKA_PROXY_SECRET) return new Response(null, { status: 404 })
			return Response.json(await bindingExposure(env.${CLOUDFLARE_DATABASE_BINDING}, request.headers.get('x-live-origin-sha256') ?? ''))
		}
		return entry.fetch(request, withIam(env), ctx)
	},
	scheduled: (controller, env, ctx) => entry.scheduled(controller, withIam(env), ctx),
}
`

interface Command {
	readonly exitCode: number
	readonly stdout: string
	readonly stderr: string
}

const run = (args: readonly string[], cwd: string, env: Readonly<Record<string, string>>): Command => {
	const result = Bun.spawnSync([...args], {
		cwd,
		env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', ...env },
		stdout: 'pipe',
		stderr: 'pipe',
	})
	return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
}

const succeeded = (what: string, command: Command): Command => {
	if (command.exitCode !== 0) throw new Error(`${what}: exit ${command.exitCode}\n${command.stderr.slice(-2000)}`)
	return command
}

const field = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined)

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN

const percentile95 = (values: readonly number[]): number =>
	[...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(values.length * 0.95) - 1)] ?? Number.NaN

/** The message of what `work` threw, or `'none'`; a write that should be refused may also be accepted, and both are facts. */
const outcome = async (work: () => Promise<unknown>): Promise<string> =>
	work().then(() => 'accepted', (error: unknown) => (error instanceof Error ? error.message : String(error)))

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeoutMs: number): Promise<T> {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = await read()
		if (done(value) || Date.now() > deadline) return value
		await Bun.sleep(2_000)
	}
}

/** The runtime role, straight to Postgres over TLS: it writes wakes as the framework does and holds the test's lock. */
const runtimeSql = (runtime: ApplicationRuntimeCredential): SQL =>
	new SQL({
		adapter: 'postgres',
		hostname: runtime.host,
		port: runtime.port,
		database: runtime.database,
		username: runtime.user,
		password: runtime.password,
		tls: true,
		max: 1,
	})

/** A wake of `job` due at the database's now, written behind the framework's back: the alarm's refresh finds it. */
const dueNow = (sql: SQL, job: string): Promise<unknown> =>
	sql.unsafe(
		`insert into fabrika_wakes (id, job, due_at, reason) values (gen_random_uuid(), $1, (extract(epoch from clock_timestamp()) * 1000)::bigint, 'claim')`,
		[job],
	)

interface LeaseRow {
	readonly holder: string | null
	readonly status: string | null
}

const leaseOf = async (sql: SQL, job: string): Promise<LeaseRow> => {
	const [row] = await sql.unsafe('select holder, last_status as status from fabrika_job_leases where job = $1', [job])
	const holder = field(row, 'holder')
	const status = field(row, 'status')
	return { holder: typeof holder === 'string' ? holder : null, status: typeof status === 'string' ? status : null }
}

const pingCount = async (sql: SQL): Promise<number> => {
	// The probe's own rows too: the relay's step counts every ping.
	const [row] = await sql.unsafe('select count(*)::int as n from pings')
	return Number(field(row, 'n'))
}

/**
 * What the application does in workerd over real Hyperdrive, through the framework rather than the probe: a relay's
 * step writes and reads; a due job runs from the alarm to its end; and an attempt that outlives its limit on a lock is
 * cancelled on the backend Hyperdrive gave its transaction, while the lock still holds.
 */
async function applicationOnHyperdrive(
	workerOrigin: string,
	artifact: ReturnType<typeof parseEncodedArtifact>,
	runtime: ApplicationRuntimeCredential,
): Promise<void> {
	const sql = runtimeSql(runtime)
	try {
		// A request: the relay's step inserts a ping and counts them, in its own transaction on the request's client.
		const plan = planEndpoint(compileEndpointTable(artifact), 'POST', '/hook/ping')
		if (plan.outcome !== 'endpoint') throw new Error('the fixture has no relay at /hook/ping')
		const relayed = await globalThis.fetch(`${workerOrigin}/hook/ping`, {
			method: 'POST',
			headers: {
				[ENDPOINT_HEADER]: formatEndpointHeader(plan.endpoint.id, endpointDigest(artifact, plan.endpoint)),
				'Content-Type': 'application/json',
			},
			body: '{}',
			redirect: 'manual',
		})
		const answer: unknown = await relayed.json()
		console.info(`hyperdrive.live: the relay request answered ${relayed.status} ${JSON.stringify(answer)}`)
		expect(relayed.status).toBe(200)
		const pinged = await pingCount(sql)
		expect(pinged).toBeGreaterThan(0)
		expect(Number(field(answer, 'pings'))).toBe(pinged)

		// A job the alarm runs to its end: `tally` reads the notes under its workload token.
		const wokenAt = Date.now()
		await dueNow(sql, 'tally')
		const tally = await eventually(() => leaseOf(sql, 'tally'), (lease) => lease.holder === null && lease.status === 'succeeded', 180_000)
		console.info(`hyperdrive.live: the alarm ran tally to ${String(tally.status)} ${Math.round((Date.now() - wokenAt) / 1000)} s after its wake`)
		expect(tally.status).toBe('succeeded')

		// A fence cancel: `overrun`'s insert waits on the test's lock past its 5 s limit; the runner cancels that backend.
		const holder = runtimeSql(runtime)
		const locked = await holder.reserve()
		try {
			await locked.unsafe('begin')
			await locked.unsafe('lock table pings in access exclusive mode')
			const waiters = async (): Promise<number[]> =>
				[...await sql.unsafe(`select pid from pg_stat_activity where usename = current_user and wait_event_type = 'Lock'`)].map((row) =>
					Number(field(row, 'pid'))
				)
			await dueNow(sql, 'overrun')
			const waiting = await eventually(waiters, (pids) => pids.length > 0, 180_000)
			console.info(`hyperdrive.live: overrun's attempt waits on the lock (${waiting.length} backend)`)
			expect(waiting).toHaveLength(1)
			expect(await eventually(waiters, (pids) => pids.length === 0, 60_000)).toEqual([])
			// The lock still holds: the cancel stopped the waiting backend, not the holder.
			expect([...await locked.unsafe('select 1 as one')]).toEqual([{ one: 1 }])
			const overrun = await eventually(() => leaseOf(sql, 'overrun'), (lease) => lease.holder === null && lease.status !== null, 60_000)
			console.info(`hyperdrive.live: overrun's lease finished ${String(overrun.status)} while the lock held`)
			expect(overrun).toEqual({ holder: null, status: 'failed' })
		} finally {
			await locked.unsafe('rollback').catch(() => undefined)
			locked.release()
			await holder.close()
		}
		// Its attempt was cancelled before its insert committed: no ping was added.
		expect(await pingCount(sql)).toBe(pinged)
	} finally {
		await sql.close()
	}
}

/**
 * What "Take offline" of an environment on Postgres relies on: the settings PATCH that adds a plain-text
 * `FABRIKA_SUSPENDED` keeps every other binding (the wrangler vars, Hyperdrive, the job object, the bucket); the version
 * it creates is the one the deployments list serves at 100%; the immediate code update resets the job object onto it.
 * Then no request reaches the application, and a wake due meanwhile is not taken for longer than the alarm's refresh and
 * a repair tick; clearing the switch serves again, and the wake runs.
 */
async function suspensionOnHyperdrive(
	api: WorkerSecretsOptions,
	worker: string,
	workerOrigin: string,
	runtime: ApplicationRuntimeCredential,
): Promise<void> {
	const status = async (): Promise<number> => (await globalThis.fetch(`${workerOrigin}/healthz`, { redirect: 'manual' })).status
	const sql = runtimeSql(runtime)
	const generation = async (): Promise<number> => {
		const [row] = await sql.unsafe(`select coalesce(max(generation), 0)::int as n from fabrika_job_leases where job = 'tally'`)
		return Number(field(row, 'n'))
	}
	try {
		const offline = await setWorkerSuspension(api, worker, true, signal())
		console.info(`hyperdrive.live: suspended: version ${offline} serves at 100% with ${FABRIKA_SUSPENDED}`)
		const refused = await eventually(status, (answer) => answer === 503, 60_000)
		console.info(`hyperdrive.live: GET /healthz while suspended answered ${refused}`)
		expect(refused).toBe(503)
		const before = await generation()
		await dueNow(sql, 'tally')
		// Past the alarm's refresh (60 s) and a repair tick (each minute): the job object takes no lease meanwhile.
		await Bun.sleep(75_000)
		expect(await status()).toBe(503)
		expect(await generation()).toBe(before)
		const online = await setWorkerSuspension(api, worker, false, signal())
		console.info(`hyperdrive.live: resumed: version ${online} serves at 100% without ${FABRIKA_SUSPENDED}`)
		const served = await eventually(status, (answer) => answer < 500, 60_000)
		console.info(`hyperdrive.live: GET /healthz after resume answered ${served}`)
		expect(served).toBeLessThan(500)
		// The resumed isolate's first request starts the scheduler, which takes the wake left while it was offline.
		const taken = await eventually(generation, (now) => now > before, 180_000)
		console.info(`hyperdrive.live: the wake left while offline ran ${taken > before ? 'after' : 'never, even after'} the resume`)
		expect(taken).toBeGreaterThan(before)
	} finally {
		await sql.close()
	}
}

/** The least `origin_connection_limit` that holds a job run's three connections (`cloudflare-platform.md`, "Hyperdrive"). */
const CONNECTION_LIMIT = 15

describe.skipIf(live === null)('an application on Postgres through Hyperdrive, against a real account and cluster', () => {
	const { accountId, apiToken, provisioningUrl, narrowToken } = live ?? { accountId: '', apiToken: '', provisioningUrl: '', narrowToken: '' }
	const api: WorkerSecretsOptions = { accountId, apiToken, fetch: (url, init) => globalThis.fetch(url, init) }
	const configsUrl = `${CF_API}/accounts/${encodeURIComponent(accountId)}/hyperdrive/configs`
	const wranglerEnv = { CLOUDFLARE_API_TOKEN: apiToken, CLOUDFLARE_ACCOUNT_ID: accountId, WRANGLER_SEND_METRICS: 'false' }
	const admin = (): SQL => new SQL({ url: provisioningUrl, adapter: 'postgres', max: 1 })

	test('provisions, binds, deploys and serves, then removes everything it created', async () => {
		const configs: string[] = []
		let bucket: string | null = null
		let worker: string | null = null
		let provisioned = false
		let rotatedRole: string | null = null
		const root = mkdtempSync(join(import.meta.dir, '.tmp-hyperdrive-live-'))
		try {
			// ─── The cluster: TLS, CREATEROLE ─────────────────────────────────────
			const sql = admin()
			try {
				const [connection] = await sql.unsafe('select ssl, version from pg_stat_ssl where pid = pg_backend_pid()')
				const [role] = await sql.unsafe('select rolcreaterole, rolsuper from pg_roles where rolname = current_user')
				console.info(`hyperdrive.live: the provisioning connection: TLS ${String(field(connection, 'ssl'))} (${String(field(connection, 'version'))})`)
				console.info(
					`hyperdrive.live: the provisioning role: CREATEROLE ${String(field(role, 'rolcreaterole'))}, superuser ${String(field(role, 'rolsuper'))}`,
				)
				// A service that routes by the login ends TLS at its proxy, so the server reports the proxy's own leg; the URL's
				// `sslmode` still makes this client use TLS or fail.
				if (loginSuffix(new URL(provisioningUrl)) === '') expect(field(connection, 'ssl')).toBe(true)
				expect(field(role, 'rolcreaterole') === true || field(role, 'rolsuper') === true).toBe(true)
			} finally {
				await sql.close()
			}

			// ─── Provisioning, as `provision-database` runs it ────────────────────
			provisioned = true
			const provisioning: ProvisionApplicationDatabaseInput = {
				provisioningUrl,
				provisioningSecret: URL_VAR,
				appId: APP,
				environment: { installation: 'live.invalid', app: APP, environment: ENVIRONMENT },
				// As the deployer names them: after the remote environment, which has no name prefix here.
				roleScope: ENVIRONMENT,
				firstProvisioning: true,
				migrationsDirectory: join(FIXTURE, 'db', 'migrations'),
				framework: { bundle: FRAMEWORK_MIGRATION_BUNDLE, migrations: FRAMEWORK_MIGRATIONS },
				runtimePassword: 'reset',
			}
			const database = await provisionApplicationDatabase(provisioning)
			if (database.state !== 'provisioned') throw new Error(`hyperdrive.live: the provisioning was refused (${database.reason})`)
			expect(database.schema).toBe(SCHEMA)
			expect(database.rotated).toBe(false)
			const origin = database.runtime

			// ─── The Hyperdrive REST shapes ───────────────────────────────────────
			const listed = await hyperdriveConfigs(api, signal())
			console.info(`hyperdrive.live: the account lists ${listed.length} Hyperdrive config(s)`)
			const rejected = await outcome(() => hyperdriveConfigs({ ...api, apiToken: 'not-a-token' }, signal()))
			console.info(`hyperdrive.live: the list with an invalid token: ${rejected}`)
			expect(rejected).not.toBe('accepted')
			if (narrowToken !== '') {
				const narrow = await outcome(() => findHyperdriveConfig({ ...api, apiToken: narrowToken }, `${PREFIX}-database`, signal()))
				console.info(`hyperdrive.live: the list with a token without Hyperdrive Edit: ${narrow}`)
				expect(narrow).toContain('needs the permission "Hyperdrive Edit"')
			}

			// Does a write check the origin? A config over a wrong password, under a name of its own.
			const badName = `${PREFIX}-badorigin`
			const bad = await outcome(async () => {
				configs.push(
					await writeHyperdriveConfig(api, { name: badName, existing: null, origin: { ...origin, password: `${origin.password}x` } }, signal()),
				)
			})
			console.info(`hyperdrive.live: creating a config whose origin refuses the password: ${bad}`)
			expect(bad).not.toContain(origin.password)

			const name = `${PREFIX}-database`
			expect(await findHyperdriveConfig(api, name, signal())).toBeNull()
			const id = await writeHyperdriveConfig(api, { name, existing: null, origin }, signal())
			configs.push(id)
			expect(id).not.toBe(PENDING_HYPERDRIVE_ID)
			expect(await findHyperdriveConfig(api, name, signal())).toBe(id)
			// The operator's limit for a server with few slots, which the deploy's own writes, sending none, must leave as it is.
			// It also keeps this run from filling the cluster.
			const limits = (config: unknown) => field(config, 'origin_connection_limit')
			const created = await cloudflareResult(api, 'reading the config', `${configsUrl}/${id}`, { method: 'GET', codesOnly: true, signal: signal() })
			console.info(`hyperdrive.live: a new config's origin_connection_limit: ${String(limits(created))}`)
			await cloudflareResult(api, "lowering the config's connection limit", `${configsUrl}/${id}`, {
				method: 'PATCH',
				json: { origin_connection_limit: CONNECTION_LIMIT },
				codesOnly: true,
				signal: signal(),
			})
			// A PUT by id with the whole body keeps the id and reads back with caching disabled (`writeHyperdriveConfig` checks it).
			expect(await writeHyperdriveConfig(api, { name, existing: id, origin }, signal())).toBe(id)
			const read = await cloudflareResult(api, 'reading the config', `${configsUrl}/${id}`, { method: 'GET', codesOnly: true, signal: signal() })
			console.info(`hyperdrive.live: the read-back carries ${JSON.stringify(Object.keys(field(read, 'origin') ?? {}).sort())} of its origin`)
			expect(field(field(read, 'origin'), 'password')).toBeUndefined()
			expect(limits(read)).toBe(CONNECTION_LIMIT)
			// The deploy reads which runtime slot the config holds from the read-back's user.
			expect(await hyperdriveConfigUser(api, { id, name }, signal())).toBe(origin.user)
			// The leg from Hyperdrive to the origin: the deploy sends no TLS setting, so this is Cloudflare's default. `mtls`
			// holds certificate ids and a mode, no secret; anything but a TLS mode would send the runtime role's password in
			// plain text.
			const mtls = field(read, 'mtls')
			const originTls = field(mtls, 'sslmode')
			console.info(`hyperdrive.live: the origin TLS the config reads back with: mtls ${mtls === undefined ? 'absent' : JSON.stringify(mtls)}`)
			expect(originTls === undefined || originTls === 'require' || originTls === 'verify-ca' || originTls === 'verify-full').toBe(true)
			// A PUT without the password: does Hyperdrive keep the stored one, or refuse?
			const { password: _password, ...withoutPassword } = origin
			const partial = await outcome(() =>
				cloudflareResult(api, 'updating the config without its password', `${configsUrl}/${id}`, {
					method: 'PUT',
					json: { name, origin: { scheme: 'postgres', ...withoutPassword }, caching: { disabled: true } },
					codesOnly: true,
					signal: signal(),
				})
			)
			console.info(`hyperdrive.live: a PUT without the password: ${partial}`)
			// Whatever it answered, the deploy's own write puts the whole config back.
			expect(await writeHyperdriveConfig(api, { name, existing: id, origin }, signal())).toBe(id)
			// A PUT by an id that does not exist.
			const missing = await outcome(() => writeHyperdriveConfig(api, { name, existing: 'f'.repeat(32), origin }, signal()))
			console.info(`hyperdrive.live: a PUT by an unknown id: ${missing}`)
			expect(missing).not.toBe('accepted')

			// ─── The application, built as the deploy builds it ───────────────────
			cpSync(FIXTURE, root, { recursive: true })
			writeFileSync(join(root, 'src', 'vocabulary.ts'), VOCABULARY)
			writeFileSync(join(root, 'src', 'world.ts'), WORLD)
			writeFileSync(join(root, 'src', 'app.ts'), APPLICATION)
			writeFileSync(join(root, 'fabrika.config.ts'), CONFIG)
			succeeded(
				'fabrika app build',
				run(['bun', CLI, 'app', 'build', '--provider=cloudflare', '--config=fabrika.config.ts', '--database=postgres'], root, {}),
			)
			const generated: unknown = await import(join(root, 'fabrika', 'contract.generated.ts'))
			const approved = field(generated, 'approvedContract')
			if (typeof approved !== 'string') throw new Error('the build wrote no approved contract')
			const artifact = parseEncodedArtifact(JSON.parse(approved))
			const workloads: LiveWorkload[] = contractWorkloads(artifact).map((workload) => ({
				...workload,
				key: `px_live_${workload.kind}_${workload.name}`,
			}))
			writeFileSync(join(root, 'live-entry.ts'), liveEntry(workloads))
			const proxySecret = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')
			const vars: Record<string, string> = {
				FABRIKA_IAM_APP_ID: `${APP}@${ENVIRONMENT}`,
				FABRIKA_IAM_ISSUER: ISSUER,
				FABRIKA_CONTRACT_DIGEST: canonicalArtifactDigest(artifact),
				FABRIKA_PROXY_SECRET: proxySecret,
				...Object.fromEntries(workloads.map((workload) => [workloadKeyVariable(workload.kind, workload.name), workload.key])),
			}

			bucket = `${PREFIX}-files`
			succeeded('wrangler r2 bucket create', run([WRANGLER, 'r2', 'bucket', 'create', bucket], root, wranglerEnv))
			worker = PREFIX
			// What the deploy writes for the application Worker of a Postgres environment (`withApplicationRuntime`).
			const wrangler = {
				name: worker,
				main: 'live-entry.ts',
				compatibility_date: '2025-10-01',
				compatibility_flags: ['nodejs_compat_v2', 'nodejs_compat_do_not_populate_process_env', 'disallow_importable_env'],
				workers_dev: true,
				preview_urls: false,
				vars,
				hyperdrive: [{ binding: CLOUDFLARE_DATABASE_BINDING, id }],
				placement: { mode: SMART_PLACEMENT.mode },
				triggers: { crons: ['* * * * *'] },
				migrations: [{ tag: 'v0001', new_sqlite_classes: ['FabrikaApplication'] }, { tag: 'v0002', new_sqlite_classes: ['FabrikaService'] }],
				durable_objects: {
					bindings: [{ name: 'FABRIKA_APPLICATION', class_name: 'FabrikaApplication' }, { name: 'FABRIKA_SERVICE', class_name: 'FabrikaService' }],
				},
				r2_buckets: [{ binding: 'FABRIKA_FILES', bucket_name: bucket }],
			}
			writeFileSync(join(root, 'wrangler.jsonc'), JSON.stringify(wrangler, null, '\t'))
			const deployed = succeeded('wrangler deploy', run([WRANGLER, 'deploy', '--config', 'wrangler.jsonc'], root, wranglerEnv))
			console.info(`hyperdrive.live: wrangler deployed the Worker with hyperdrive and placement (${deployed.stdout.split('\n').length} lines of output)`)

			const subdomain = field(
				await cloudflareResult(api, 'reading the workers.dev subdomain', `${CF_API}/accounts/${encodeURIComponent(accountId)}/workers/subdomain`, {
					method: 'GET',
					signal: signal(),
				}),
				'subdomain',
			)
			if (typeof subdomain !== 'string' || subdomain === '') throw new Error('the account has no workers.dev subdomain')
			const workerOrigin = `https://${worker}.${subdomain}.workers.dev`

			// ─── The application boots on Postgres, and its job object repairs ─────
			const health = await eventually(
				() =>
					globalThis.fetch(`${workerOrigin}/healthz`, { redirect: 'manual' }).then(async (response) => ({
						status: response.status,
						body: await response.text(),
					})),
				(answer) => answer.status !== 404 && answer.status !== 522 && answer.status !== 530,
				90_000,
			)
			console.info(`hyperdrive.live: GET /healthz answered ${health.status}`)
			expect(health.status).toBeLessThan(500)
			const leases = async (): Promise<number> => {
				const sql = admin()
				try {
					const [row] = await sql.unsafe(`select count(*)::int as n from ${SCHEMA}.fabrika_job_leases where job = 'tally'`)
					return Number(field(row, 'n'))
				} finally {
					await sql.close()
				}
			}
			expect(await eventually(leases, (count) => count > 0, 120_000)).toBeGreaterThan(0)

			// ─── What the runtime relies on of Hyperdrive, from inside the Worker ──
			const probe = async (): Promise<HyperdriveProbeReport> => {
				const response = await globalThis.fetch(`${workerOrigin}/__live/probe`, { headers: { 'x-live-probe': proxySecret }, redirect: 'manual' })
				if (!response.ok) throw new Error(`the probe answered ${response.status}`)
				const report: HyperdriveProbeReport = await response.json()
				return report
			}
			// The binding hands the Worker Hyperdrive's own credential, never the origin's: the derived runtime password stays
			// out of the Worker. Compared inside it by SHA-256, so neither value is sent back or printed.
			const exposure = await globalThis.fetch(`${workerOrigin}/__live/exposure`, {
				headers: { 'x-live-probe': proxySecret, 'x-live-origin-sha256': new Bun.CryptoHasher('sha256').update(origin.password).digest('hex') },
				redirect: 'manual',
			})
			if (!exposure.ok) throw new Error(`the exposure probe answered ${exposure.status}`)
			const exposed: BindingExposure = await exposure.json()
			console.info(`hyperdrive.live: the binding's ${exposed.checked.join(', ')} compared with the origin password: ${exposed.exposes.length} match(es)`)
			expect(exposed.checked).toContain('password')
			expect(exposed.checked).toContain('connectionString')
			expect(exposed.exposes).toEqual([])
			const roundTrips: number[] = []
			const reports: HyperdriveProbeReport[] = []
			for (let attempt = 0; attempt < 3; attempt++) {
				const started = performance.now()
				reports.push(await probe())
				roundTrips.push(performance.now() - started)
			}
			for (const report of reports) {
				expect(report.searchPath.schemas.every((schema) => schema === SCHEMA)).toBe(true)
				expect(new Set(report.transaction.pids).size).toBe(1)
				expect(new Set(report.transaction.began).size).toBe(1)
				expect(report.transaction.committed).toBe(true)
				expect(report.setConfig.inside).toBe('set')
				expect(report.setConfig.after.every((value) => value === '')).toBe(true)
				// 57014 query_canceled: the cancel by pid and xact_start reached the backend Hyperdrive held for the transaction.
				expect(report.cancel.matched).toBe(true)
				expect(report.cancel.sqlstate).toBe('57014')
				expect(report.cancel.waitedMs).toBeLessThan(10_000)
			}
			const first = reports.flatMap((report) => report.latency.first)
			const reserve = reports.flatMap((report) => report.latency.reserve)
			const next = reports.flatMap((report) => report.latency.next)
			const types = reports.flatMap((report) => report.latency.types)
			console.info(
				`hyperdrive.live: a fresh client's connect and first statement: median ${median(first)} ms, p95 ${
					percentile95(first)
				} ms (${first.length} samples)`,
			)
			console.info(`hyperdrive.live: the next statement on it: median ${median(next)} ms, p95 ${percentile95(next)} ms`)
			console.info(
				`hyperdrive.live: postgres.js's per-connection type query (fetch_types), on its own on an open connection: median ${median(types)} ms, p95 ${
					percentile95(types)
				} ms; it is part of a fresh connection's reserve, median ${median(reserve)} ms, p95 ${percentile95(reserve)} ms`,
			)
			console.info(`hyperdrive.live: a whole probe request from here: ${roundTrips.map((ms) => Math.round(ms)).join(', ')} ms`)

			// ─── The application in workerd: a request, an alarm's job, a fence cancel ──
			await applicationOnHyperdrive(workerOrigin, artifact, database.runtime)

			// ─── Suspension: the switch on the Worker, confirmed by Cloudflare (ADR-0065 §10) ──
			// Before the rotation, as `dml_`: the rotation below probes the Worker throughout, so it runs once it serves again.
			await suspensionOnHyperdrive(api, worker, workerOrigin, database.runtime)

			// ─── Rotating the provisioning credential under the running Worker (ADR-0065 §10) ──
			// Another CREATEROLE role, granted ADMIN on the environment's roles as an operator grants it: the new credential.
			const roles = environmentDatabaseRoles(APP, ENVIRONMENT)
			const rotated = new URL(provisioningUrl)
			const suffix = loginSuffix(rotated)
			const rotatedName = `hdliverot${RUN}`
			rotated.username = `${rotatedName}${suffix}`
			rotated.password = Array.from(crypto.getRandomValues(new Uint8Array(24)), (byte) => byte.toString(16).padStart(2, '0')).join('')
			const grant = admin()
			try {
				await grant.unsafe(`create role ${rotatedName} login createrole password '${rotated.password}'`)
				rotatedRole = rotatedName
				await grant.unsafe(`grant ${roles.migration}, ${roles.runtime}, ${roles.standby} to ${rotatedName} with admin option`)
			} finally {
				await grant.close()
			}
			const moved = await provisionApplicationDatabase({
				...provisioning,
				provisioningUrl: rotated.toString(),
				firstProvisioning: false,
				runtimePassword: 'keep',
			})
			if (moved.state !== 'provisioned') throw new Error(`hyperdrive.live: the rotation was refused (${moved.reason})`)
			expect({ user: moved.runtime.user, rotated: moved.rotated }).toEqual({ user: `${roles.standby}${suffix}`, rotated: true })
			// The Worker is probed across the PUT, the production wait and the retirement, a quarter second apart: a rotation
			// without downtime fails none.
			const failures: string[] = []
			const probing = { done: false, probes: 0, failures }
			const prober = (async () => {
				while (!probing.done) {
					probing.probes++
					await probe().catch((error: unknown) => probing.failures.push(error instanceof Error ? error.message : String(error)))
					await Bun.sleep(250)
				}
			})()
			const sessions = async (role: string): Promise<number> => {
				const sql = admin()
				try {
					const [row] = await sql.unsafe('select count(*)::int as n from pg_stat_activity where usename = $1', [role])
					return Number(field(row, 'n'))
				} finally {
					await sql.close()
				}
			}
			// The retirement as the deploys run it, on the production schedule: the deploy that PUTs records the move, and a
			// later one retires the old slot once the move is `RETIRE_STANDBY_AFTER_MS` old and no session of it is busy or was active within the window.
			const retirement = (moved: boolean) =>
				retireApplicationStandby({
					provisioningUrl: rotated.toString(),
					provisioningSecret: URL_VAR,
					appId: APP,
					roleScope: ENVIRONMENT,
					runtimeRole: roles.standby,
					moved,
				})
			try {
				expect(await writeHyperdriveConfig(api, { name, existing: id, origin: moved.runtime }, signal())).toBe(id)
				expect(await retirement(true)).toMatchObject({ state: 'waiting', role: roles.runtime, reason: 'recorded' })
				const startedOnNew = performance.now()
				const onNew = await eventually(() => sessions(roles.standby), (count) => count > 0, 120_000)
				console.info(
					`hyperdrive.live: after the PUT, Hyperdrive connects as the new slot within ${
						Math.round(performance.now() - startedOnNew)
					} ms (${onNew} session(s))`,
				)
				// A deploy soon after retires nothing yet.
				expect(await retirement(false)).toMatchObject({ state: 'waiting', reason: 'recent' })
				await Bun.sleep(20_000)
				console.info(`hyperdrive.live: 20 s after the PUT the old slot still holds ${await sessions(roles.runtime)} session(s)`)
				// Deploys a minute apart until one retires it: the wait passes, and then no session of the old slot may be busy
				// or have been active within the window. Each answer is printed: how long a stale edge kept connecting as the old slot.
				const startedWaiting = performance.now()
				const retired = await eventually(
					async () => {
						const answer = await retirement(false)
						console.info(
							`hyperdrive.live: a deploy's retirement ${Math.round((performance.now() - startedWaiting) / 1000)} s on: ${JSON.stringify(answer)}`,
						)
						if (answer.state !== 'retired') await Bun.sleep(58_000)
						return answer
					},
					(answer) => answer.state === 'retired',
					RETIRE_STANDBY_AFTER_MS + 300_000,
				)
				expect(retired).toEqual({ state: 'retired', role: roles.runtime })
				await Bun.sleep(30_000)
				console.info(`hyperdrive.live: 30 s after the retirement the old slot holds ${await sessions(roles.runtime)} session(s)`)
			} finally {
				probing.done = true
				await prober
			}
			console.info(
				`hyperdrive.live: ${probing.probes} probe(s) across the rotation's PUT and retirement, ${probing.failures.length} failed${
					probing.failures.length === 0 ? '' : ` (${[...new Set(probing.failures)].join('; ')})`
				}`,
			)
			expect(probing.failures).toEqual([])

			// ─── Removing an environment deletes its config (removeEnvironment) ───
			// A config of its own under an environment's name whose Workers never existed: the removal deletes it, and a
			// second removal finds it gone. With a token without Hyperdrive Edit, it deletes nothing and names the config.
			const removedSelf = { app: APP, env: RUN }
			const removedName = hyperdriveConfigName(REMOVAL_PREFIX, removedSelf)
			const removedId = await writeHyperdriveConfig(api, { name: removedName, existing: null, origin: moved.runtime }, signal())
			configs.push(removedId)
			const removalOptions = { ...api, namePrefix: REMOVAL_PREFIX }
			const removalInput = { self: removedSelf, storage: 'postgres' as const, installation: [removedSelf] }
			if (narrowToken !== '') {
				const narrow = await removeEnvironment({ ...removalOptions, apiToken: narrowToken }, removalInput, signal())
				console.info(
					`hyperdrive.live: removing with a token without Hyperdrive Edit: ${narrow.state}, ${
						narrow.state === 'removed' ? narrow.removed.length : 0
					} removed`,
				)
				expect(narrow.state === 'removed' && narrow.removed.length === 0 && narrow.kept.some((line) => line.includes(removedName))).toBe(true)
			}
			const removal = await removeEnvironment(removalOptions, removalInput, signal())
			expect(removal).toMatchObject({ state: 'removed', removed: [`the Hyperdrive config \`${removedName}\``] })
			expect(await findHyperdriveConfig(api, removedName, signal())).toBeNull()
			configs.splice(configs.indexOf(removedId), 1)
			expect(await removeEnvironment(removalOptions, removalInput, signal())).toMatchObject({ state: 'removed', removed: [] })
			// A DELETE of an id that no longer exists: what `deleteHyperdriveConfig` reads as gone.
			expect(await deleteHyperdriveConfig(api, { id: removedId, name: removedName }, signal())).toBe('gone')
			// Does Cloudflare refuse to delete a config a deployed Worker binds? The removal never asks it to; the answer is
			// recorded. If it deletes, the running Worker loses its database, which the probe then shows.
			const bound = await deleteHyperdriveConfig(api, { id, name }, signal()).catch((error: unknown) =>
				error instanceof Error ? error.message : String(error)
			)
			console.info(`hyperdrive.live: deleting the config the running Worker binds: ${bound}`)
			if (bound === 'deleted') {
				configs.splice(configs.indexOf(id), 1)
				const after = await outcome(() => probe())
				console.info(`hyperdrive.live: the Worker's probe after its config was deleted: ${after}`)
			}
		} finally {
			const left: string[] = []
			if (worker !== null) {
				const removed = run([WRANGLER, 'delete', '--name', worker, '--force'], root, wranglerEnv)
				if (removed.exitCode !== 0) left.push(`the Worker ${worker}`)
			}
			if (bucket !== null) {
				const removed = run([WRANGLER, 'r2', 'bucket', 'delete', bucket], root, wranglerEnv)
				if (removed.exitCode !== 0) left.push(`the R2 bucket ${bucket}`)
			}
			for (const id of configs) {
				const removed = await outcome(() =>
					cloudflareResult(api, 'deleting a Hyperdrive config', `${configsUrl}/${id}`, { method: 'DELETE', codesOnly: true, signal: signal() })
				)
				if (removed !== 'accepted') left.push(`the Hyperdrive config ${id}`)
			}
			if (provisioned) {
				const dropped = await outcome(() => dropApplicationDatabase(provisioningUrl, APP, ENVIRONMENT))
				if (dropped !== 'accepted') left.push(`the schema ${SCHEMA} and its roles`)
			}
			if (rotatedRole !== null) {
				const role = rotatedRole
				const dropped = await outcome(async () => {
					const sql = admin()
					try {
						await sql.unsafe(`drop role ${role}`)
					} finally {
						await sql.close()
					}
				})
				if (dropped !== 'accepted') left.push(`the role ${role}`)
			}
			rmSync(root, { recursive: true, force: true })
			if (left.length > 0) console.error(`hyperdrive.live: could not remove ${left.join(', ')}; delete them by hand`)
		}
	}, 900_000 + RETIRE_STANDBY_AFTER_MS + 300_000)
})
