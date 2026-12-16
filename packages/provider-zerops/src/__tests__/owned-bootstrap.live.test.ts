// The database bootstrap of an application that owns its database (ADR-0098 rule 8), run against a REAL Zerops account.
//
// Opt-in, like the platform-facts table: configure it and it runs, leave it unconfigured and it skips.
//
//   FABRIKA_LIVE_ZEROPS_TOKEN=<access token> FABRIKA_LIVE_ZEROPS_PROJECT_ID=<throwaway project> \
//     bun test packages/provider-zerops/src/__tests__/owned-bootstrap.live.test.ts
//
// WHAT IT DOES TO THE PROJECT. It imports a `postgresql:single@18` and an `alpine/bun@1.3` deploy service named
// `ob<run id>*`, writes the two login passwords on the deploy service as SENSITIVE variables it generates, and runs the
// deploy's own bootstrap step (`runOwnedBootstrap`) against the same two services, in order: with a bootstrap that
// creates both logins with `Bun.SQL` and connects as the migrating one (it runs and records its digest on the deploy
// service), again unchanged (it skips and imports nothing), with an extra argument (it runs again and records the new
// digest), with one that exits 1 (it removes that digest first and records none), and once more after it imported an `ob<run id>boot` itself with the step's own import
// (its `FABRIKA_OWNED_BOOTSTRAP_OF` marker included), a leftover the step must recognise and delete first. The cases
// build on each other's digest, so they run in this order. Each run that is due creates and deletes its own
// `ob<run id>boot`. Afterwards it deletes, by id, only the services it created, a failed case included. It settles what
// the reference documents leave UNVERIFIED: that a SENSITIVE variable of the deploy service resolves through a
// cross-service reference inside the bootstrap's container, and that the marker an import writes is listed by name.
// Both bootstraps print a marker their command does not spell, and the relayed build log must not carry it: the runtime
// window, with the superuser, is never relayed.
//
// The token is read here and put in one header. No variable value is logged or asserted on but the plain digest.

import type { ProviderRunEvents } from '@fabrika/provider-contract'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { createZeropsApi, waitForProcess, type ZeropsApi } from '../api'
import { defaultSleep } from '../collaborators'
import { FABRIKA_CHECK_VERSION, renderOwnedBootstrapDescriptor, ZEROPS_START_MIN_RAM_GB, type ZeropsOwnedExecution } from '../execution'
import { createZeropsArtifactSourceDescriptor } from '../manifest'
import { ownedBootstrapFingerprint, type OwnedBootstrapRun, renderOwnedBootImportYaml, runOwnedBootstrap } from '../owned-bootstrap'
import { generateLoginPassword, loginPasswordVariable, OWNED_BOOTSTRAP_DIGEST, ownedBootHostname } from '../owned-database'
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
			+ `it imports a throwaway PostgreSQL and a deploy service named ${RUN_PREFIX}*, runs the bootstrap step five times (each due run on `
			+ 'its own throwaway service), and deletes every service it created again',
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
 * What both bootstraps print in their container. The script joins it at runtime, so no build command, which the build
 * log shows, spells it: a relayed line that holds it came from the runtime window.
 */
const markerOf = (runId: string): string => `owned-bootstrap-runtime-${runId}`

/** Prints the marker, joined at runtime. */
const markerScript = (runId: string): string => `console.log(['owned', 'bootstrap', 'runtime', ${JSON.stringify(runId)}].join('-'))\n`

/**
 * The application's bootstrap: prints the marker, creates or updates both logins with the passwords it was handed, then
 * connects as the migrating login and runs `select 1`. Any failure exits non-zero. It prints no value.
 */
const bootstrapScript = (): string => {
	const [migrateVariable, serveVariable] = [loginPasswordVariable(LOGINS.migrate), loginPasswordVariable(LOGINS.serve)]
	return [
		"import { SQL } from 'bun'",
		"import './marker.ts'",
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

/**
 * An application that owns its database: the boot build runs the package-replacement check, which holds an owned
 * application to its contract and trusted packages only, so the bootstrap may use a database driver.
 */
const CONTRACT = [
	"import { defineContract } from '@fabrika/app/contract'",
	'',
	"export const contract = defineContract({ app: 'probe', database: 'owned', dimensions: {}, actions: {}, roles: {} }, (c) => ({",
	"\thealth: c.health('/health'),",
	'}))',
	'',
].join('\n')

const filesOf = (runId: string): readonly ArchiveFile[] => [
	{ path: 'package.json', contents: `${JSON.stringify({ name: 'fabrika-owned-bootstrap-probe', private: true, type: 'module' }, null, 2)}\n` },
	{ path: 'fabrika.contract.ts', contents: CONTRACT },
	{ path: 'marker.ts', contents: markerScript(runId) },
	{ path: 'bootstrap.ts', contents: bootstrapScript() },
]

/** Uploads the probe archive to the reserved version, answering the coordinates it was asked for, as Control's source does. */
const archiveSource = (files: readonly ArchiveFile[]): ZeropsSourcePort => ({
	resolve: () => Promise.reject(new Error('the live bootstrap resolves no repository')),
	upload: async (input) => {
		const uploaded = await fetch(input.uploadUrl, { method: 'PUT', body: probeArchive({ directoryEntries: true, files }), signal: input.signal })
		// Never the URL and never the body: both can carry the presigned credential.
		if (!uploaded.ok) throw new Error(`owned-bootstrap.live: uploading the archive answered ${uploaded.status}`)
		return { commitSha: input.commitSha, descriptorSha256: input.descriptorSha256, entryCount: files.length, expandedBytes: 0 }
	},
})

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
	const boot = ownedBootHostname(deployService)
	const planned = [boot, deployService, database]
	const marker = markerOf(runId)
	/** Every service this file created, by the id its import answered: teardown deletes these and nothing else. */
	const created: { hostname: string; id: string }[] = []
	let api: ZeropsApi
	let deployServiceId = ''
	let databaseServiceId = ''

	let lines: string[] = []
	/** The step's own `imported <boot> (<id>)` line names the service it created. */
	const recordImport = (line: string): void => {
		const imported = /^ {2}imported ([a-z0-9]+) \(([A-Za-z0-9_-]+)\)$/.exec(line)
		if (imported?.[1] !== undefined && imported[2] !== undefined) created.push({ hostname: imported[1], id: imported[2] })
	}
	const bootstrap = async (runtime: ZeropsOwnedRuntime): Promise<void> => {
		lines = []
		const contents = `zerops:\n  - setup: ${deployService}\n`
		const owned: ZeropsOwnedExecution = { runtime, databaseHostname: database, migrateDatabaseUrl: '', serveDatabaseUrl: '' }
		const signal = AbortSignal.timeout(CASE_TIMEOUT_MS)
		const run: OwnedBootstrapRun = {
			api,
			source: archiveSource(filesOf(runId)),
			sleep: defaultSleep,
			projectId: account?.projectId ?? '',
			deployService: { hostname: deployService, serviceId: deployServiceId, type: 'alpine/bun@1.3', minRam: ZEROPS_START_MIN_RAM_GB },
			declaration: { bootstrap: runtime.bootstrap, logins: runtime.logins, databaseHostname: database },
			descriptor: renderOwnedBootstrapDescriptor(contents, undefined, deployService, owned, FABRIKA_CHECK_VERSION),
			upload: {
				runId,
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
				recordImport(line)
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
		console.info(`owned-bootstrap.live: run ${runId} creates ${planned.join(', ')} in the configured project`)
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
		for (const service of imported.services) created.push({ hostname: service.name, id: service.id })
		for (const process of imported.services.flatMap((service) => service.processes)) {
			await waitForProcess({ api, processId: process.id, sleep: defaultSleep, signal, label: 'the import' })
		}
		const deploy = imported.services.find((service) => service.name === deployService)
		const db = imported.services.find((service) => service.name === database)
		if (deploy === undefined || db === undefined) throw new Error('owned-bootstrap.live: the import did not report both services')
		deployServiceId = deploy.id
		databaseServiceId = db.id
		// As registration writes them: sensitive, generated here, never printed.
		for (const key of [loginPasswordVariable(LOGINS.migrate), loginPasswordVariable(LOGINS.serve)]) {
			await api.putServiceEnv({ serviceId: deploy.id, key, value: generateLoginPassword(), sensitive: true, signal })
		}
	}, SETUP_TIMEOUT_MS)

	afterAll(async () => {
		if (account === null) return
		const survivors: string[] = []
		for (const { hostname, id } of created) {
			// One service's failure must not cost the others their delete.
			try {
				const signal = AbortSignal.timeout(CLEANUP_TIMEOUT_MS)
				const process = await api.deleteService({ serviceId: id, signal })
				if (process !== null) await waitForProcess({ api, processId: process.id, sleep: defaultSleep, signal, label: `the deletion of ${hostname}` })
			} catch (error) {
				survivors.push(`${hostname} (${id})`)
				console.warn(`owned-bootstrap.live: could not delete ${hostname} — ${error instanceof Error ? error.name : 'unknown failure'}`)
			}
		}
		console.info(`owned-bootstrap.live: cleaned up ${created.map(({ hostname }) => hostname).join(', ')}`)
		if (survivors.length > 0) console.warn(`owned-bootstrap.live: STILL PRESENT, delete by hand — ${survivors.join(', ')}`)
	}, CLEANUP_TIMEOUT_MS * 5)

	/** The relayed build lines: present, so the marker's absence means something, and without the marker. */
	const expectBuildLinesWithoutMarker = (): void => {
		expect(lines.some((line) => line.startsWith('  │ '))).toBe(true)
		expect(lines.filter((line) => line.includes(marker))).toEqual([])
	}

	const runtime = (bootstrap: string): ZeropsOwnedRuntime => ({ bootstrap, build: 'true', migrate: 'true', start: 'true', logins: LOGINS })

	const fingerprintOf = (bootstrapCommand: string): Promise<string> =>
		ownedBootstrapFingerprint({ bootstrap: bootstrapCommand, logins: LOGINS, database: { hostname: database, serviceId: databaseServiceId } })

	/** The deploy service's digest, when it holds one: plain, and its value. The digest is no secret. */
	const storedDigest = async (): Promise<string | undefined> => {
		const records = await api.listServiceEnv({ serviceId: deployServiceId, signal: AbortSignal.timeout(30_000) })
		const record = records.find((candidate) => candidate.key === OWNED_BOOTSTRAP_DIGEST)
		if (record === undefined) return undefined
		expect(record.sensitive).toBe(false)
		return record.sensitive ? undefined : record.content
	}

	test('runs on the first deploy and records its digest, skips an unchanged declaration, and runs a changed one again', async () => {
		// (a) The first run creates both logins with the passwords of the deploy service, relays no runtime line, and
		// deletes its service.
		await bootstrap(runtime('bun bootstrap.ts'))
		expect(await exists(boot)).toBe(false)
		expect(lines).toContain('  the bootstrap runs: no bootstrap has run on this deploy service')
		expect(lines).toContain(`  the bootstrap ran; ${boot} is deleted`)
		expectBuildLinesWithoutMarker()
		const first = await fingerprintOf('bun bootstrap.ts')
		expect(await storedDigest()).toBe(first)

		// (b) The same declaration skips: no import, so no boot service.
		const createdBefore = created.length
		await bootstrap(runtime('bun bootstrap.ts'))
		expect(lines.some((line) => /^ {2}bootstrap declaration unchanged \([0-9a-f]{12}\); skipped$/.test(line))).toBe(true)
		expect(lines.filter((line) => line.startsWith('  imported '))).toEqual([])
		expect(created.length).toBe(createdBefore)
		expect(await exists(boot)).toBe(false)
		expect(await storedDigest()).toBe(first)

		// (c) A changed command runs again and records its own digest.
		await bootstrap(runtime('bun bootstrap.ts --again'))
		expect(lines.some((line) => line.startsWith('  the bootstrap runs: the bootstrap declaration changed ('))).toBe(true)
		expect(lines).toContain(`  the bootstrap ran; ${boot} is deleted`)
		expect(await exists(boot)).toBe(false)
		const second = await fingerprintOf('bun bootstrap.ts --again')
		expect(second).not.toBe(first)
		expect(await storedDigest()).toBe(second)
	}, CASE_TIMEOUT_MS * 2 + SETUP_TIMEOUT_MS)

	test('a bootstrap that exits 1 fails the step, relays no runtime line, leaves no digest, and its service is deleted too', async () => {
		await expect(bootstrap(runtime('bun marker.ts && exit 1'))).rejects.toThrow('zerops: the database bootstrap failed')
		expect(await exists(boot)).toBe(false)
		expectBuildLinesWithoutMarker()
		// The earlier digest went before the import: the database may be ahead of it now.
		expect(await storedDigest()).toBeUndefined()
	}, CASE_TIMEOUT_MS)

	test('deletes a leftover under the bootstrap hostname (its runtime, the marker) first, then runs on a service of its own', async () => {
		const signal = AbortSignal.timeout(SETUP_TIMEOUT_MS)
		// The step's own import, as a run cut off right after it would leave it.
		const imported = await api.importServices({
			projectId: account?.projectId ?? '',
			yaml: renderOwnedBootImportYaml({ hostname: deployService, type: 'alpine/bun@1.3', minRam: ZEROPS_START_MIN_RAM_GB }),
			signal,
		})
		const leftover = imported.services.find((service) => service.name === boot)
		if (leftover === undefined) throw new Error('owned-bootstrap.live: the import did not report the leftover')
		created.push({ hostname: boot, id: leftover.id })
		for (const process of leftover.processes) await waitForProcess({ api, processId: process.id, sleep: defaultSleep, signal, label: 'the leftover' })

		// No digest is stored after the failed case, so the run is due; the sweep runs before the gate either way.
		await bootstrap(runtime('bun bootstrap.ts'))
		expect(lines).toContain(`  deleting ${boot}, the bootstrap service an interrupted deploy left`)
		const own = created.at(-1)
		expect(own?.hostname).toBe(boot)
		expect(own?.id).not.toBe(leftover.id)
		expect(await exists(boot)).toBe(false)
	}, CASE_TIMEOUT_MS + SETUP_TIMEOUT_MS)
})
