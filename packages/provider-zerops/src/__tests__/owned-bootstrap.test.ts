// The bootstrap of an application that owns its database (ADR-0098 rule 8): the throwaway service's descriptor and
// import, the hostname it reserves, and the gate that decides whether it runs. The step itself runs in
// `provider.test.ts`, against the fake platform.

import type { JsonValue } from '@fabrika/provider-contract'
import { contractProxyTable } from '@fabrika/proxy-core/manifest'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ZeropsServiceEnv } from '../api'
import { parseZeropsDescriptor } from '../descriptor'
import { ownedBootMinRam, renderOwnedBootstrapDescriptor, ZEROPS_START_MIN_RAM_GB, type ZeropsOwnedExecution } from '../execution'
import { compileFabrikaManifest, createZeropsArtifactSourceDescriptor, zeropsArtifactCodec } from '../manifest'
import { ownedBootstrapFingerprint, readOwnedBootstrapGate, renderOwnedBootImportYaml } from '../owned-bootstrap'
import { OWNED_BOOTSTRAP_DIGEST, ownedBootHostname } from '../owned-database'
import type { ZeropsAppConfig, ZeropsServiceSpec } from '../types'
import { OWNED_CONTRACT, OWNED_RUNTIME } from './fixtures/owned'

const OWNED: ZeropsOwnedExecution = { runtime: OWNED_RUNTIME, databaseHostname: 'shopdb', migrateDatabaseUrl: '', serveDatabaseUrl: '' }

/** The application's own `@fabrika/check` release, which the deploy's build checks with too. */
const CHECK_RELEASE = '0.9.0'

describe("the bootstrap service's descriptor", () => {
	test('builds the commit, checks its packages before the bootstrap is written, runs it as its one init command, and holds references only', () => {
		const descriptor = 'zerops:\n  - setup: shopapi\n    build:\n      base: alpine/bun@1.4\n      os: alpine\n'
		const rendered = renderOwnedBootstrapDescriptor(descriptor, undefined, 'shopapi', OWNED, CHECK_RELEASE)
		expect(rendered.setup).toBe('shopapiboot')
		expect(rendered.contents).toBe(
			[
				'zerops:',
				'  - setup: shopapiboot',
				'    build:',
				'      base:',
				'        - alpine/bun@1.4',
				'      os: alpine',
				'      buildCommands:',
				'        - "bun install --frozen-lockfile && bun run build"',
				'        - "cd /tmp && bun x --bun -p @fabrika/check@0.9.0 fabrika-check /build/source"',
				'        - "mkdir -p fabrika"',
				`        - "printf '%s\\\\n' '#!/bin/sh' 'set -eu' 'cd /var/www' 'bun run db:bootstrap' > fabrika/owned-bootstrap.generated.sh"`,
				'      deployFiles:',
				'        - "./"',
				'    run:',
				'      base: alpine/bun@1.4',
				'      initCommands:',
				'        - "sh /var/www/fabrika/owned-bootstrap.generated.sh"',
				'      start: "zsc noop --silent"',
				'      envVariables:',
				'        FABRIKA_BOOTSTRAP_DATABASE_URL: "postgresql://${shopdb_superUser}:${shopdb_superUserPassword}@${shopdb_hostname}:${shopdb_port}/${shopdb_dbName}?sslmode=disable"',
				'        FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD: "${shopapi_FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD}"',
				'        FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD: "${shopapi_FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD}"',
				'',
			].join('\n'),
		)
	})

	test('starts on the runtime of every contract application when the setup names no base', () => {
		const rendered = renderOwnedBootstrapDescriptor('zerops:\n  - setup: shopapi\n', 'shopapi', 'shopapi', OWNED, CHECK_RELEASE)
		const [setup] = arrayOf(parseZeropsDescriptor(rendered.contents).document['zerops'])
		expect(mappingOf(mappingOf(setup)['build'])['base']).toEqual(['alpine/bun@1.3'])
		expect(mappingOf(mappingOf(setup)['run'])['base']).toBe('alpine/bun@1.3')
	})

	test('refuses a variable that would hold anything but references to the database and the deploy service', () => {
		// `${shop_db_…}` names the host `shop`, which is neither.
		expect(() =>
			renderOwnedBootstrapDescriptor('zerops:\n  - setup: shopapi\n', undefined, 'shopapi', { ...OWNED, databaseHostname: 'shop_db' }, CHECK_RELEASE)
		)
			.toThrow(
				'zerops: the bootstrap variable `FABRIKA_BOOTSTRAP_DATABASE_URL` holds something other than references to the database and the deploy service',
			)
	})
})

describe("the bootstrap service's script", () => {
	const roots: string[] = []
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true })
	})

	/** Writes the script as the build would, then runs the init command; answers its exit status. */
	const initStatus = async (bootstrap: string): Promise<number> => {
		const root = mkdtempSync(join(tmpdir(), 'fabrika-boot-'))
		roots.push(root)
		mkdirSync(join(root, 'fabrika'))
		const rendered = renderOwnedBootstrapDescriptor('zerops:\n  - setup: shopapi\n', undefined, 'shopapi', {
			...OWNED,
			runtime: { ...OWNED_RUNTIME, bootstrap },
		}, CHECK_RELEASE)
		const setup = mappingOf(arrayOf(parseZeropsDescriptor(rendered.contents).document['zerops'])[0])
		const write = arrayOf(mappingOf(setup['build'])['buildCommands'])[3]
		const [init] = arrayOf(mappingOf(setup['run'])['initCommands'])
		if (typeof write !== 'string' || typeof init !== 'string') throw new Error('expected the script write and the init command')
		const sh = (command: string): Promise<number> =>
			Bun.spawn(['/bin/sh', '-c', command.replaceAll('/var/www', root)], { cwd: root, env: { PATH: process.env['PATH'] ?? '' } }).exited
		expect(await sh(write)).toBe(0)
		return await sh(init)
	}

	test("a shell list runs whole, and its exit status is the init command's", async () => {
		expect(await initStatus('true && true')).toBe(0)
		expect(await initStatus('true && false')).not.toBe(0)
		expect(await initStatus('false || exit 3')).toBe(3)
		expect(await initStatus('exit 1')).toBe(1)
	})
})

describe("the bootstrap service's import", () => {
	test("creates one isolated container of the deploy service type, marked as the bootstrap's, and never adopts an existing service", () => {
		expect(renderOwnedBootImportYaml({ hostname: 'shopapi', type: 'alpine/bun@1.3', minRam: 0.25 })).toBe(
			[
				'services:',
				'  - hostname: shopapiboot',
				'    type: alpine/bun@1.3',
				'    envIsolation: service',
				'    override: false',
				'    minContainers: 1',
				'    maxContainers: 1',
				'    verticalAutoscaling:',
				'      minRam: 0.25',
				'    envSecrets:',
				'      FABRIKA_OWNED_BOOTSTRAP_OF: shopapi',
				'',
			].join('\n'),
		)
	})

	test("starts with the deploy service's declared minimum RAM, and never below what a started container needs", () => {
		const services = (verticalAutoscaling?: JsonValue) => [{
			hostname: 'shopapi',
			type: 'alpine/bun@1.3',
			...(verticalAutoscaling === undefined ? {} : { verticalAutoscaling }),
		}]
		expect(ownedBootMinRam(services(), 'shopapi')).toBe(ZEROPS_START_MIN_RAM_GB)
		expect(ownedBootMinRam(services({ minRam: 0.125 }), 'shopapi')).toBe(ZEROPS_START_MIN_RAM_GB)
		expect(ownedBootMinRam(services({ minRam: 1 }), 'shopapi')).toBe(1)
	})
})

describe('the hostname the bootstrap reserves', () => {
	const DATABASE: ZeropsServiceSpec = { hostname: 'shopdb', type: 'postgresql:single@18' }
	const ownedApp = (deployService: string, extra: ZeropsServiceSpec[] = []): ZeropsAppConfig => ({
		id: 'shop',
		target: {
			platform: 'zerops',
			services: () => [DATABASE, { hostname: deployService, type: 'alpine/bun@1.3' }, ...extra],
			deployService,
			contract: OWNED_CONTRACT,
			proxy: { upstream: `${deployService}:3000`, ...contractProxyTable(OWNED_CONTRACT) },
			runtime: { owned: OWNED_RUNTIME },
		},
	})
	const compile = async (config: ZeropsAppConfig) =>
		compileFabrikaManifest(config, 'prod', await createZeropsArtifactSourceDescriptor(`zerops:\n  - setup: ${config.target.deployService}\n`))

	test('is the deploy service with `boot` up to 21 characters, unchanged', () => {
		expect(ownedBootHostname('shopapi')).toBe('shopapiboot')
		expect(ownedBootHostname('a'.repeat(21))).toBe(`${'a'.repeat(21)}boot`)
	})

	test('keeps 17 characters and a hash of the whole name for a longer one, so names sharing a beginning differ', async () => {
		const [first, second] = [`${'a'.repeat(21)}bcde`, `${'a'.repeat(21)}bcdf`]
		// FNV-1a of the whole hostname, 4 base36 characters: stable across releases, since a claim names the result.
		expect(ownedBootHostname(first)).toBe('aaaaaaaaaaaaaaaaafxesboot')
		expect(ownedBootHostname(second)).toMatch(/^a{17}[a-z0-9]{4}boot$/)
		expect(ownedBootHostname(second)).not.toBe(ownedBootHostname(first))
		expect(ownedBootHostname(`${'a'.repeat(21)}b`)).toHaveLength(25)
		expect((await compile(ownedApp(first))).target.deployService).toBe(first)
	})

	test('refuses a declared service under the bootstrap hostname at build', async () => {
		await expect(compile(ownedApp('shopapi', [{ hostname: 'shopapiboot', type: 'alpine/bun@1.3' }]))).rejects.toThrow(
			'zerops: the service `shopapiboot` is reserved for the bootstrap of an application that owns its database',
		)
	})

	test('a stored artifact that declares it still decodes (ADR-0062): registration refuses it instead', async () => {
		const built = await compile(ownedApp('shopapi'))
		const stored = {
			...built,
			target: {
				...built.target,
				importDocument: {
					...built.target.importDocument,
					services: [
						...built.target.importDocument.services,
						...built.target.importDocument.services.filter((service) => service.hostname === 'shopapi').map((service) => ({
							...service,
							hostname: 'shopapiboot',
						})),
					],
				},
			},
		}
		const decoded = zeropsArtifactCodec.decode(zeropsArtifactCodec.encode(stored))
		expect(decoded.target.importDocument.services.map((service) => service.hostname)).toContain('shopapiboot')
	})
})

const mappingOf = (value: JsonValue | undefined): { readonly [key: string]: JsonValue } => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected a mapping')
	return value
}

const arrayOf = (value: JsonValue | undefined): readonly JsonValue[] => {
	if (!Array.isArray(value)) throw new Error('expected a list')
	return value
}

describe("the bootstrap's gate", () => {
	const DECLARATION = { bootstrap: OWNED_RUNTIME.bootstrap, logins: OWNED_RUNTIME.logins, database: { hostname: 'shopdb', serviceId: 'service-db' } }

	test('fingerprints the declaration as sha256 of its canonical JSON, and every field moves it', async () => {
		// Pinned: the digest a deployed environment holds must not move with a refactor, or every deploy reruns its bootstrap.
		expect(await ownedBootstrapFingerprint(DECLARATION)).toBe('sha256:f7e04c8d31f556dbb68b47c77ef1e8a3db016a027967c311e2198521e837c3f0')
		const variants = [
			{ ...DECLARATION, bootstrap: `${DECLARATION.bootstrap} --again` },
			{ ...DECLARATION, logins: { ...DECLARATION.logins, migrate: 'shop_owner' } },
			{ ...DECLARATION, logins: { ...DECLARATION.logins, serve: 'shop_reader' } },
			{ ...DECLARATION, database: { ...DECLARATION.database, hostname: 'shopdb2' } },
			{ ...DECLARATION, database: { ...DECLARATION.database, serviceId: 'service-db-2' } },
		]
		const digests = await Promise.all([DECLARATION, ...variants].map((declaration) => ownedBootstrapFingerprint(declaration)))
		expect(new Set(digests).size).toBe(digests.length)
	})

	/** The gate over a platform holding `database` under `shopdb` and the deploy service's `records`. */
	const gate = (records: ZeropsServiceEnv[], database: { id: string } | null = { id: 'service-db' }) =>
		readOwnedBootstrapGate({
			api: {
				findService: async ({ hostname }) =>
					database === null || hostname !== 'shopdb' ? null : { id: database.id, name: hostname, subdomainAccess: false },
				listServiceEnv: async () => records,
			},
			projectId: 'project-1',
			deployServiceId: 'service-1',
			declaration: { bootstrap: DECLARATION.bootstrap, logins: DECLARATION.logins, databaseHostname: 'shopdb' },
			bound: (request) => request(new AbortController().signal),
		})
	const digest = async (content?: string): Promise<ZeropsServiceEnv> => ({
		id: 'env-digest',
		key: OWNED_BOOTSTRAP_DIGEST,
		type: 'USER',
		sensitive: false,
		content: content ?? await ownedBootstrapFingerprint(DECLARATION),
	})

	test('is due on a deploy service without the digest', async () => {
		expect(await gate([])).toEqual({
			due: true,
			reason: 'no bootstrap has run on this deploy service',
			fingerprint: await ownedBootstrapFingerprint(DECLARATION),
			staleDigestId: null,
		})
	})

	test('skips when the stored digest is this declaration', async () => {
		expect(await gate([await digest()])).toEqual({
			due: false,
			reason: 'bootstrap declaration unchanged (f7e04c8d31f5)',
			fingerprint: await ownedBootstrapFingerprint(DECLARATION),
			staleDigestId: null,
		})
	})

	test('is due when the database service was recreated under the same hostname', async () => {
		const answer = await gate([await digest()], { id: 'service-db-2' })
		expect(answer.due).toBe(true)
		expect(answer.reason).toMatch(/^the bootstrap declaration changed \(f7e04c8d31f5 → [0-9a-f]{12}\)$/)
		expect(answer.staleDigestId).toBe('env-digest')
	})

	test('is due when the stored value is not a fingerprint, and never quotes it', async () => {
		const answer = await gate([await digest('sha256:NOT-A-DIGEST-but-someones-text')])
		expect(answer).toMatchObject({ due: true, reason: `${OWNED_BOOTSTRAP_DIGEST} is not a fingerprint`, staleDigestId: 'env-digest' })
		expect(answer.reason).not.toContain('NOT-A')
		// Upper-case hex and a short digest are not `ownedBootstrapFingerprint`'s form either.
		expect((await gate([await digest(`sha256:${'A'.repeat(64)}`)])).reason).toBe(`${OWNED_BOOTSTRAP_DIGEST} is not a fingerprint`)
		expect((await gate([await digest('sha256:abc')])).reason).toBe(`${OWNED_BOOTSTRAP_DIGEST} is not a fingerprint`)
	})

	test('is due when the digest reads as sensitive, whatever it holds', async () => {
		const sensitive: ZeropsServiceEnv = { id: 'env-digest', key: OWNED_BOOTSTRAP_DIGEST, type: 'USER', sensitive: true }
		expect(await gate([sensitive])).toMatchObject({ due: true, reason: `${OWNED_BOOTSTRAP_DIGEST} is not readable`, staleDigestId: 'env-digest' })
	})

	test('is due, with nothing to fingerprint, while the database service does not exist yet', async () => {
		expect(await gate([await digest()], null)).toEqual({
			due: true,
			reason: 'the database service shopdb does not exist yet',
			fingerprint: null,
			staleDigestId: null,
		})
	})
})
