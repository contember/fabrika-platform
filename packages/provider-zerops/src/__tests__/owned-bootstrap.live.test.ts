// The database bootstrap of an application that owns its database (ADR-0098 rule 8), run against a REAL Zerops account.
//
// Opt-in, like the platform-facts table: configure it and it runs, leave it unconfigured and it skips.
//
//   FABRIKA_LIVE_ZEROPS_TOKEN=<access token> FABRIKA_LIVE_ZEROPS_PROJECT_ID=<throwaway project> \
//     bun test packages/provider-zerops/src/__tests__/owned-bootstrap.live.test.ts
//
// WHAT IT DOES TO THE PROJECT. It imports a `postgresql:single@18` and an `alpine/bun@1.3` deploy service named
// `ob<run id>*`, writes the two login passwords on the deploy service as SENSITIVE variables it generates, and runs the
// deploy's own bootstrap step (`runOwnedBootstrap`) twice: once with a bootstrap that creates both logins with
// `Bun.SQL` and connects as the migrating one, once with one that exits 1. Each run creates and deletes its own
// `ob<run id>boot`. It deletes every service it created afterwards, a failed case included. It settles what the
// reference documents leave UNVERIFIED: that a SENSITIVE variable of the deploy service resolves through a cross-service
// reference inside the bootstrap's container.
//
// The token is read here and put in one header. No variable value is ever logged or asserted on.

import type { ProviderRunEvents } from '@fabrika/provider-contract'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createZeropsApi, waitForProcess, type ZeropsApi } from '../api'
import { defaultSleep } from '../collaborators'
import { renderOwnedBootstrapDescriptor, type ZeropsOwnedExecution } from '../execution'
import { createZeropsArtifactSourceDescriptor } from '../manifest'
import { type OwnedBootstrapRun, runOwnedBootstrap } from '../owned-bootstrap'
import { generateLoginPassword, loginPasswordVariable, ownedBootHostname } from '../owned-database'
import type { ZeropsSourcePort } from '../source/port'
import type { ZeropsOwnedRuntime } from '../types'
import { type ArchiveFile, probeArchive } from './platform-facts-archive'

const PREFIX = 'FABRIKA_LIVE_ZEROPS_'
const TOKEN_VAR = `${PREFIX}TOKEN`
const PROJECT_VAR = `${PREFIX}PROJECT_ID`
const REQUIRED_NAMES = [TOKEN_VAR, PROJECT_VAR]

/** A Zerops id is an opaque URL-safe token. Nothing outside this shape may reach a request path. */
const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]+$/

const present = (value: string | undefined): boolean => value !== undefined && value !== ''

/** No configuration skips; a PARTIAL configuration throws rather than producing a false green. */
const readLiveAccount = (environment: Record<string, string | undefined>): { token: string; projectId: string } | null => {
	if (!REQUIRED_NAMES.some((name) => present(environment[name]))) return null
	const missing = REQUIRED_NAMES.filter((name) => !present(environment[name]))
	if (missing.length > 0) throw new Error(`Incomplete live Zerops test configuration; missing ${missing.join(', ')}`)
	const projectId = environment[PROJECT_VAR] ?? ''
	if (!PROJECT_ID_PATTERN.test(projectId)) throw new Error(`${PROJECT_VAR} must match ${PROJECT_ID_PATTERN.source}`)
	return { token: environment[TOKEN_VAR] ?? '', projectId }
}

const account = readLiveAccount(process.env)

const RUN_PREFIX = 'ob'

if (account === null) {
	console.warn(
		`owned-bootstrap.live.test.ts skipped: set ${TOKEN_VAR} and ${PROJECT_VAR} to run the database bootstrap against a real Zerops account — `
			+ `it imports a throwaway PostgreSQL and a deploy service named ${RUN_PREFIX}*, runs the bootstrap twice (each on its own `
			+ 'throwaway service), and deletes every service it created again',
	)
}

/** Eight lowercase alphanumeric characters: the deploy service `ob<run id>` is 10 of the 21 an owned one may have. */
const newRunId = (): string =>
	Array.from(crypto.getRandomValues(new Uint8Array(5)), (byte) => byte.toString(36).padStart(2, '0')).join('').slice(0, 8)

/** One bootstrap builds, starts a container and runs its init command: minutes, bounded by Zerops' own hour. */
const CASE_TIMEOUT_MS = 20 * 60 * 1000
const SETUP_TIMEOUT_MS = 10 * 60 * 1000
const CLEANUP_TIMEOUT_MS = 3 * 60 * 1000

const LOGINS: ZeropsOwnedRuntime['logins'] = { migrate: 'obmigrator', serve: 'obruntime' }

/**
 * The application's bootstrap: creates or updates both logins with the passwords it was handed, then connects as the
 * migrating login and runs `select 1`. Any failure exits non-zero. It prints no value.
 */
const bootstrapScript = (): string => {
	const [migrateVariable, serveVariable] = [loginPasswordVariable(LOGINS.migrate), loginPasswordVariable(LOGINS.serve)]
	return [
		"import { SQL } from 'bun'",
		'',
		'const required = (name) => {',
		'\tconst value = process.env[name]',
		"\tif (value === undefined || value === '') {",
		'\t\tconsole.error(`bootstrap: ${name} is not set`)',
		'\t\tprocess.exit(1)',
		'\t}',
		'\treturn value',
		'}',
		"const superuserUrl = required('FABRIKA_BOOTSTRAP_DATABASE_URL')",
		`const logins = [[${JSON.stringify(LOGINS.migrate)}, required(${JSON.stringify(migrateVariable)})], [${JSON.stringify(LOGINS.serve)}, required(${
			JSON.stringify(serveVariable)
		})]]`,
		'const superuser = new SQL({ url: superuserUrl, max: 1 })',
		'for (const [login, password] of logins) {',
		'\tif (!/^[0-9a-f]{64}$/.test(password)) {',
		'\t\tconsole.error(`bootstrap: the password of ${login} is not 64 hex digits`)',
		'\t\tprocess.exit(1)',
		'\t}',
		'\tconst [row] = await superuser`select count(*)::int as n from pg_roles where rolname = ${login}`',
		"\tawait superuser.unsafe(`${row.n === 0 ? 'CREATE' : 'ALTER'} ROLE ${login} LOGIN PASSWORD '${password}'`)",
		'}',
		'await superuser.close()',
		'const url = new URL(superuserUrl)',
		'url.username = logins[0][0]',
		'url.password = logins[0][1]',
		'const migrator = new SQL({ url: url.toString(), max: 1 })',
		'const [answer] = await migrator`select 1 as one`',
		'await migrator.close()',
		'if (answer?.one !== 1) process.exit(1)',
		"console.log('bootstrap: both logins are ready')",
		'',
	].join('\n')
}

const FILES: readonly ArchiveFile[] = [
	{ path: 'package.json', contents: `${JSON.stringify({ name: 'fabrika-owned-bootstrap-probe', private: true, type: 'module' }, null, 2)}\n` },
	{ path: 'bootstrap.ts', contents: bootstrapScript() },
]

/** Uploads the probe archive to the reserved version, answering the coordinates it was asked for, as Control's source does. */
const archiveSource: ZeropsSourcePort = {
	resolve: () => Promise.reject(new Error('the live bootstrap resolves no repository')),
	upload: async (input) => {
		const uploaded = await fetch(input.uploadUrl, { method: 'PUT', body: probeArchive({ directoryEntries: true, files: FILES }), signal: input.signal })
		// Never the URL and never the body: both can carry the presigned credential.
		if (!uploaded.ok) throw new Error(`owned-bootstrap.live: uploading the archive answered ${uploaded.status}`)
		return { commitSha: input.commitSha, descriptorSha256: input.descriptorSha256, entryCount: FILES.length, expandedBytes: 0 }
	},
}

const events: ProviderRunEvents = {
	log: () => {},
	externalId: () => Promise.reject(new Error('the bootstrap records no external id')),
	checkpoint: () => Promise.reject(new Error('the bootstrap records no checkpoint')),
	boundary: async () => {},
}

describe.skipIf(account === null)('the database bootstrap, against a real Zerops account', () => {
	const runId = newRunId()
	const database = `${RUN_PREFIX}${runId}db`
	const deployService = `${RUN_PREFIX}${runId}`
	const created = [ownedBootHostname(deployService), deployService, database]
	let api: ZeropsApi

	const lines: string[] = []
	const bootstrap = async (runtime: ZeropsOwnedRuntime): Promise<void> => {
		const contents = `zerops:\n  - setup: ${deployService}\n`
		const owned: ZeropsOwnedExecution = { runtime, databaseHostname: database, migrateDatabaseUrl: '', serveDatabaseUrl: '' }
		const signal = AbortSignal.timeout(CASE_TIMEOUT_MS)
		const run: OwnedBootstrapRun = {
			api,
			source: archiveSource,
			sleep: defaultSleep,
			projectId: account?.projectId ?? '',
			deployService: { hostname: deployService, type: 'alpine/bun@1.3' },
			descriptor: renderOwnedBootstrapDescriptor(contents, undefined, deployService, owned),
			upload: {
				name: `${deployService}-boot`,
				repository: { owner: 'fabrika', name: 'owned-bootstrap-probe' },
				commitSha: '0'.repeat(40),
				descriptorSha256: (await createZeropsArtifactSourceDescriptor(contents)).sha256,
			},
			events,
			signal,
			assertRunning: (current) => current.throwIfAborted(),
			deadlineMs: Date.now() + CASE_TIMEOUT_MS,
			log: (line) => {
				lines.push(line)
				console.info(`owned-bootstrap.live:${line}`)
			},
		}
		await runOwnedBootstrap(run)
	}

	const exists = async (hostname: string): Promise<boolean> =>
		(await api.findService({ projectId: account?.projectId ?? '', hostname, signal: AbortSignal.timeout(30_000) })) !== null

	beforeAll(async () => {
		if (account === null) return
		api = createZeropsApi({ token: account.token })
		const signal = AbortSignal.timeout(SETUP_TIMEOUT_MS)
		console.info(`owned-bootstrap.live: run ${runId} creates ${created.join(', ')} in the configured project`)
		const imported = await api.importServices({
			projectId: account.projectId,
			yaml: [
				'services:',
				`  - hostname: ${database}`,
				'    type: postgresql:single@18',
				'    profile: oltp-hobby',
				'    envIsolation: service',
				'    override: false',
				`  - hostname: ${deployService}`,
				'    type: alpine/bun@1.3',
				'    envIsolation: service',
				'    override: false',
				'    startWithoutCode: true',
				'',
			].join('\n'),
			signal,
		})
		for (const process of imported.services.flatMap((service) => service.processes)) {
			await waitForProcess({ api, processId: process.id, sleep: defaultSleep, signal, label: 'the import' })
		}
		const deploy = imported.services.find((service) => service.name === deployService)
		if (deploy === undefined) throw new Error('owned-bootstrap.live: the import did not report the deploy service')
		// As registration writes them: sensitive, generated here, never printed.
		for (const key of [loginPasswordVariable(LOGINS.migrate), loginPasswordVariable(LOGINS.serve)]) {
			await api.putServiceEnv({ serviceId: deploy.id, key, value: generateLoginPassword(), sensitive: true, signal })
		}
	}, SETUP_TIMEOUT_MS)

	afterAll(async () => {
		if (account === null) return
		const survivors: string[] = []
		for (const hostname of created) {
			// One name's failure must not cost the others their delete.
			try {
				const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
				const service = await api.findService({ projectId: account.projectId, hostname, signal })
				if (service === null) continue
				const process = await api.deleteService({ serviceId: service.id, signal })
				if (process !== null) await waitForProcess({ api, processId: process.id, sleep: defaultSleep, signal, label: `the deletion of ${hostname}` })
				if (await exists(hostname)) survivors.push(hostname)
			} catch (error) {
				survivors.push(hostname)
				console.warn(`owned-bootstrap.live: could not delete ${hostname} — ${error instanceof Error ? error.name : 'unknown failure'}`)
			}
		}
		console.info(`owned-bootstrap.live: cleaned up ${created.join(', ')}`)
		if (survivors.length > 0) console.warn(`owned-bootstrap.live: STILL PRESENT, delete by hand — ${survivors.join(', ')}`)
	}, CLEANUP_TIMEOUT_MS * 3)

	const runtime = (bootstrap: string): ZeropsOwnedRuntime => ({ bootstrap, build: 'true', migrate: 'true', start: 'true', logins: LOGINS })

	test('creates both logins with the passwords of the deploy service, and deletes its service', async () => {
		await bootstrap(runtime('bun bootstrap.ts'))
		expect(await exists(ownedBootHostname(deployService))).toBe(false)
		expect(lines).toContain(`  the bootstrap ran; ${ownedBootHostname(deployService)} is deleted`)
	}, CASE_TIMEOUT_MS)

	test('a bootstrap that exits 1 fails the step, and its service is deleted too', async () => {
		await expect(bootstrap(runtime('exit 1'))).rejects.toThrow('zerops: the database bootstrap failed')
		expect(await exists(ownedBootHostname(deployService))).toBe(false)
	}, CASE_TIMEOUT_MS)
})
