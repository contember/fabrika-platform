// The owned branch (ADR-0098 rule 8): an application that owns its database runs its own build, migrate and start, on
// two logins of its own PostgreSQL service, and the PostgreSQL superuser reaches none of it.

import { contractDigest } from '@fabrika/auth-core'
import type { JsonValue } from '@fabrika/provider-contract'
import { contractProxyTable } from '@fabrika/proxy-core/manifest'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { useSharedPostgres } from '../authoring'
import { parseZeropsDescriptor } from '../descriptor'
import { FABRIKA_CHECK_VERSION, renderLockedExecutionDescriptor, type ZeropsLockedExecution, zeropsStartMinRam } from '../execution'
import { assertApplicationSecretName } from '../managed-env'
import {
	compileFabrikaManifest,
	createZeropsArtifactSourceDescriptor,
	type FabrikaManifest,
	lockedExecutionFor,
	lockedExecutionOf,
	parseFabrikaManifest,
	zeropsArtifactCodec,
} from '../manifest'
import { generateLoginPassword, isOwnedDatabaseVariableName, missingLoginPasswords } from '../owned-database'
import type { ZeropsAppConfig, ZeropsOwnedRuntime, ZeropsServiceSpec } from '../types'
import { approvedContract } from './fixtures/access'
import { OWNED_CONTRACT, OWNED_RUNTIME, UNOWNED_CONTRACT } from './fixtures/owned'

const API: ZeropsServiceSpec = { hostname: 'shopapi', type: 'alpine/bun@1.3' }
const DATABASE: ZeropsServiceSpec = { hostname: 'shopdb', type: 'postgresql:single@18' }
const DESCRIPTOR = 'zerops:\n  - setup: shopapi\n'

/** The configuration without `runtime`, as an application that does not own its database writes it. */
const withoutRuntime = (config: ZeropsAppConfig): ZeropsAppConfig => {
	const { runtime: _runtime, ...target } = config.target
	return { ...config, target }
}

const ownedApp = (target: Partial<ZeropsAppConfig['target']> = {}): ZeropsAppConfig => {
	const contract = target.contract ?? OWNED_CONTRACT
	return {
		id: 'shop',
		target: {
			platform: 'zerops',
			services: () => [DATABASE, API],
			deployService: 'shopapi',
			contract,
			proxy: { upstream: 'shopapi:3000', ...contractProxyTable(contract) },
			runtime: { owned: OWNED_RUNTIME },
			...target,
		},
	}
}

const compile = async (config: ZeropsAppConfig, contents = DESCRIPTOR): Promise<FabrikaManifest> =>
	compileFabrikaManifest(config, 'prod', await createZeropsArtifactSourceDescriptor(contents))

type Mapping = { readonly [key: string]: JsonValue }

const mapping = (value: JsonValue | undefined): Mapping => {
	if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('expected a mapping')
	return value
}

const approvedExecution = (manifest: FabrikaManifest, contract = OWNED_CONTRACT): ZeropsLockedExecution => {
	const execution = lockedExecutionFor(manifest, { access: approvedContract(contract) }, false)
	if (execution === null) throw new Error('expected a locked execution')
	return execution
}

const render = (manifest: FabrikaManifest, execution = approvedExecution(manifest)): Mapping => {
	const rendered = renderLockedExecutionDescriptor(manifest.target.sourceDescriptor.contents, manifest.target.zeropsSetup, 'r1', execution)
	const setups = parseZeropsDescriptor(rendered.contents).document['zerops']
	if (!Array.isArray(setups) || setups.length !== 1) throw new Error('expected one setup')
	return mapping(setups[0])
}

const READINESS =
	`bun -e "const end = Date.now() + 9000; while (Date.now() < end) { try { if ((await fetch('http://127.0.0.1:3000/healthz', { signal: AbortSignal.timeout(2000) })).ok) process.exit(0) } catch {} await Bun.sleep(200) } process.exit(1)"`

const loginUrl = (login: string, variable: string): string =>
	`postgresql://${login}:\${${variable}}@\${shopdb_hostname}:\${shopdb_port}/\${shopdb_dbName}?sslmode=disable`

describe('the generated setup of an application that owns its database', () => {
	test("runs the application's build, then the pinned package-replacement check, then migrate before start", async () => {
		const manifest = await compile(ownedApp())
		expect(manifest.target.contract?.owned).toBe(true)
		expect(manifest.target.owned).toEqual(OWNED_RUNTIME)
		expect(zeropsArtifactCodec.decode(zeropsArtifactCodec.encode(manifest))).toEqual(manifest)
		expect(render(manifest)).toEqual({
			setup: 'shopapi',
			build: {
				base: ['alpine/bun@1.3'],
				buildCommands: [
					'bun install --frozen-lockfile && bun run build',
					`cd /tmp && bun x --bun -p @fabrika/check@${FABRIKA_CHECK_VERSION} fabrika-check /build/source`,
					'mkdir -p fabrika',
					"printf '%s\\n' '#!/bin/sh' 'set -eu' 'cd /var/www' 'exec bun run db:migrate' > fabrika/owned-migrate.generated.sh",
					"printf '%s\\n' '#!/bin/sh' 'set -eu' 'cd /var/www' 'unset FABRIKA_APP_DATABASE_URL FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD `awk \"BEGIN { for (k in ENVIRON) if (k ~ /^FABRIKA_DATABASE_[A-Z][A-Z0-9_]*_PASSWORD/ && k !~ /[^A-Z0-9_]/ && substr(k, length(k) - 8) == \\\"_PASSWORD\\\") print k }\"`' 'awk \"BEGIN { for (k in ENVIRON) if (k == \\\"FABRIKA_APP_DATABASE_URL\\\" || (k ~ /^FABRIKA_DATABASE_[A-Z][A-Z0-9_]*_PASSWORD/ && k !~ /[^A-Z0-9_]/ && substr(k, length(k) - 8) == \\\"_PASSWORD\\\")) exit 1 }\" || { echo \"fabrika: the migrating login is still in the environment of the server, which does not start\" >&2; exit 1; }' 'exec bun run start' > fabrika/owned-start.generated.sh",
				],
				deployFiles: ['./'],
			},
			deploy: { readinessCheck: { exec: { command: READINESS }, retryPeriod: '10s', failureTimeout: '180s' } },
			run: {
				base: 'alpine/bun@1.3',
				initCommands: ['sh /var/www/fabrika/owned-migrate.generated.sh'],
				start: 'sh /var/www/fabrika/owned-start.generated.sh',
				ports: [{ port: 3000, httpSupport: true }],
				healthCheck: {
					httpGet: { port: 3000, path: '/healthz' },
					execPeriod: '10s',
					disconnectTimeout: '30s',
					recoveryTimeout: '10s',
					failureTimeout: '120s',
				},
				envVariables: {
					PORT: '3000',
					FABRIKA_CONTRACT_DIGEST: contractDigest(OWNED_CONTRACT),
					FABRIKA_RELEASE: 'r1',
					FABRIKA_APP_DATABASE_URL: loginUrl('shop_migrator', 'FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD'),
					FABRIKA_APP_RUNTIME_DATABASE_URL: loginUrl('shop_runtime', 'FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD'),
				},
			},
		})
	})

	test("the deploy service's descriptor holds the PostgreSQL superuser nowhere, and does not run the bootstrap", async () => {
		const manifest = await compile(ownedApp())
		const execution = approvedExecution(manifest)
		expect(execution.databaseUrl).toBeNull()
		const rendered = renderLockedExecutionDescriptor(manifest.target.sourceDescriptor.contents, manifest.target.zeropsSetup, 'r1', execution)
		expect(rendered.contents).not.toContain('superUser')
		expect(rendered.contents).not.toContain('FABRIKA_BOOTSTRAP_DATABASE_URL')
		expect(rendered.contents).not.toContain(OWNED_RUNTIME.bootstrap)
	})

	test('a release that drains stops the old containers before its own containers migrate', async () => {
		const manifest = await compile(ownedApp({ runtime: { owned: { ...OWNED_RUNTIME, drain: true } } }))
		const setup = render(manifest)
		// With `temporaryShutdown` the old containers stop before the new ones start; migrate is a new container's init command.
		expect(mapping(setup['deploy'])['temporaryShutdown']).toBe(true)
		expect(mapping(setup['run'])['initCommands']).toEqual(['sh /var/www/fabrika/owned-migrate.generated.sh'])
		expect(mapping(render(await compile(ownedApp())))['deploy']).not.toHaveProperty('temporaryShutdown')
	})

	test('starts on the one build base it names, and refuses authored build commands or a list of bases', async () => {
		const based = render(await compile(ownedApp(), 'zerops:\n  - setup: shopapi\n    build:\n      base: alpine/bun@1.4\n'))
		expect(mapping(based['build'])['base']).toEqual(['alpine/bun@1.4'])
		expect(mapping(based['run'])['base']).toBe('alpine/bun@1.4')
		await expect(compile(ownedApp(), 'zerops:\n  - setup: shopapi\n    build:\n      buildCommands: ["bun run build"]\n')).rejects.toThrow(
			'sets `build.buildCommands`; an application that owns its database builds with `runtime.owned.build`',
		)
		await expect(compile(ownedApp(), 'zerops:\n  - setup: shopapi\n    build:\n      base: [alpine/bun@1.3, nodejs@22]\n')).rejects.toThrow(
			'sets `build.base`; the run section starts on the build base, so it is one name',
		)
		await expect(compile(ownedApp(), 'zerops:\n  - setup: shopapi\n    run:\n      start: bun run start\n')).rejects.toThrow('sets `run.start`')
	})

	test('starts its containers with the memory of an application with a database, and sizes no connections', async () => {
		expect(zeropsStartMinRam(approvedExecution(await compile(ownedApp())))).toBe(0.25)
	})
})

describe('the owned branch is selected by the approved contract', () => {
	test('the approved owned contract selects it, and the build-time reading agrees', async () => {
		const manifest = await compile(ownedApp())
		expect(approvedExecution(manifest).owned?.runtime).toEqual(OWNED_RUNTIME)
		expect(lockedExecutionOf(manifest)?.owned?.runtime).toEqual(OWNED_RUNTIME)
	})

	test('an approved owned contract without runtime.owned is refused', async () => {
		const unowned = await compile(withoutRuntime(ownedApp({ contract: UNOWNED_CONTRACT })))
		expect(() => approvedExecution(unowned, OWNED_CONTRACT)).toThrow(
			"zerops: the approved contract owns its database (database: 'owned'), and the artifact declares no runtime.owned",
		)
	})

	test('runtime.owned without an approved owned contract is refused', async () => {
		const owned = await compile(ownedApp())
		expect(() => approvedExecution(owned, UNOWNED_CONTRACT)).toThrow(
			"zerops: the artifact declares runtime.owned, and the approved contract does not declare database: 'owned'",
		)
	})

	test('the build refuses either mismatch too, and so does the decode of a stored artifact', async () => {
		await expect(compile(ownedApp({ contract: UNOWNED_CONTRACT }))).rejects.toThrow(
			"invalid fabrika manifest: runtime.owned runs only with a contract that declares database: 'owned'",
		)
		await expect(compile(withoutRuntime(ownedApp()))).rejects.toThrow(
			"invalid fabrika manifest: a contract that declares database: 'owned' runs the application's own commands; declare runtime: { owned }",
		)
		const encoded = mapping(zeropsArtifactCodec.encode(await compile(ownedApp())))
		const { owned: _owned, ...target } = mapping(encoded['target'])
		expect(() => parseFabrikaManifest({ ...encoded, target })).toThrow('declare runtime: { owned }')
	})
})

describe('the database of an application that owns it', () => {
	test("is one PostgreSQL service of its own: a namespace's shared one, or none, is refused", async () => {
		const shared = ownedApp({ services: () => [API], namespaceResources: [useSharedPostgres()] })
		await expect(compile(shared)).rejects.toThrow(
			"an application that owns its database declares one PostgreSQL service of its own; a namespace's shared PostgreSQL cannot hold its cluster-level roles",
		)
		await expect(compile(ownedApp({ services: () => [API] }))).rejects.toThrow('declares one PostgreSQL service of its own')
	})

	test('names two different logins, neither one of the service users', async () => {
		const withLogins = (logins: ZeropsOwnedRuntime['logins']) => ownedApp({ runtime: { owned: { ...OWNED_RUNTIME, logins } } })
		await expect(compile(withLogins({ migrate: 'shop', serve: 'shop' }))).rejects.toThrow('names two different logins')
		await expect(compile(withLogins({ migrate: 'postgres', serve: 'shop' }))).rejects.toThrow('runtime.owned.logins.migrate is a role name')
		await expect(compile(withLogins({ migrate: 'shop', serve: 'Shop-Runtime' }))).rejects.toThrow('runtime.owned.logins.serve is a role name')
	})

	test('migrate and start are one executable and its arguments: a shell list, pipe, redirection or expansion is refused', async () => {
		const refused = [
			'bun run prepare && bun run db:migrate',
			'bun run db:migrate; echo done',
			'bun run db:migrate || true',
			'bun run db:migrate | tee log',
			'bun run db:migrate > log',
			'bun run db:migrate &',
			'(bun run db:migrate)',
			'bun run db:migrate *',
			'bun run ${shopdb_superUserPassword}',
			"sh -c 'x'",
			'bun  run start',
			'--',
			'-x bun run start',
			'a\nb',
			' ',
		]
		for (const field of ['migrate', 'start'] as const) {
			for (const command of refused) {
				await expect(compile(ownedApp({ runtime: { owned: { ...OWNED_RUNTIME, [field]: command } } }))).rejects.toThrow(
					`runtime.owned.${field} is one executable and its arguments`,
				)
			}
		}
		const manifest = await compile(
			ownedApp({ runtime: { owned: { ...OWNED_RUNTIME, migrate: 'bun run --cwd=apps/core db:migrate', start: 'bun dist/server.js' } } }),
		)
		expect(manifest.target.owned?.migrate).toBe('bun run --cwd=apps/core db:migrate')
	})

	test('the build and the bootstrap may be a command list, without a quote, a backquote, a backslash or $', async () => {
		for (const build of ['bun install && bun run build ${shopdb_superUserPassword}', "sh -c 'x'", 'a\nb', ' ']) {
			await expect(compile(ownedApp({ runtime: { owned: { ...OWNED_RUNTIME, build } } }))).rejects.toThrow(
				'runtime.owned.build is one command of printable ASCII',
			)
		}
	})

	test('a login password is 32 random bytes as hex, generated only for a login whose variable is absent', () => {
		const password = generateLoginPassword()
		expect(password).toMatch(/^[0-9a-f]{64}$/)
		expect(generateLoginPassword()).not.toBe(password)
		expect(missingLoginPasswords(OWNED_RUNTIME, []).map(({ key }) => key)).toEqual([
			'FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD',
			'FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD',
		])
		expect(missingLoginPasswords(OWNED_RUNTIME, ['FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD']).map(({ key }) => key)).toEqual([
			'FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD',
		])
	})

	test('its configuration takes no login password name of any login, nor the bootstrap credential', async () => {
		for (const name of ['FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD', 'FABRIKA_DATABASE_SHOP_OLD_PASSWORD', 'FABRIKA_BOOTSTRAP_DATABASE_URL']) {
			await expect(compile({ ...ownedApp(), pipeline: { vars: [name] } })).rejects.toThrow(
				`zerops: \`${name}\` is kept for the login passwords and the bootstrap of an application that owns its database`,
			)
			await expect(compile({ ...ownedApp(), pipeline: { secrets: [name] } })).rejects.toThrow('is kept for the login passwords')
		}
		// Not a login password: the family is `FABRIKA_DATABASE_<LOGIN>_PASSWORD`, and a login starts with a letter.
		const outside = ['FABRIKA_DATABASE_REGION', 'FABRIKA_DATABASE__PASSWORD', 'FABRIKA_DATABASE_1_PASSWORD']
		expect((await compile({ ...ownedApp(), pipeline: { vars: outside } })).app.pipeline.vars).toEqual(outside)
	})

	test('an application that does not own its database keeps those names, so an artifact of an earlier release still decodes', async () => {
		const names = ['FABRIKA_DATABASE_REGION', 'FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD', 'FABRIKA_BOOTSTRAP_DATABASE_URL']
		const unowned = await compile({ ...withoutRuntime(ownedApp({ contract: UNOWNED_CONTRACT })), pipeline: { vars: names, secrets: names } })
		expect(parseFabrikaManifest(zeropsArtifactCodec.encode(unowned))).toEqual(unowned)
		for (const name of names) expect(() => assertApplicationSecretName(name)).not.toThrow()
	})
})

describe('the generated scripts of an application that owns its database', () => {
	const roots: string[] = []
	afterAll(() => {
		for (const root of roots) rmSync(root, { recursive: true, force: true })
	})

	/** The service environment of a container: both logins, as Zerops resolves the references. */
	const SERVICE_ENVIRONMENT: Record<string, string> = {
		FABRIKA_APP_DATABASE_URL: 'postgresql://shop_migrator:m@shopdb:5432/db',
		FABRIKA_APP_RUNTIME_DATABASE_URL: 'postgresql://shop_runtime:r@shopdb:5432/db',
		FABRIKA_DATABASE_SHOP_MIGRATOR_PASSWORD: 'm',
		FABRIKA_DATABASE_SHOP_RUNTIME_PASSWORD: 'r',
	}

	const run = async (root: string, command: string, env: Record<string, string>): Promise<{ code: number; stdout: string }> => {
		const child = Bun.spawn(['/bin/sh', '-c', command.replaceAll('/var/www', root)], {
			cwd: root,
			env: { PATH: process.env['PATH'] ?? '', ...env },
			stdout: 'pipe',
			stderr: 'inherit',
		})
		const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()])
		return { code, stdout }
	}

	/** Builds the scripts of `runtime` into a scratch root, as the build would: its init command and its start. */
	const built = async (runtime: ZeropsOwnedRuntime): Promise<{ root: string; init: string; start: string }> => {
		const root = mkdtempSync(join(tmpdir(), 'fabrika-owned-'))
		roots.push(root)
		// Each stand-in prints the names of the database variables it received, never a value.
		const names = 'env | cut -d= -f1 | grep -E "DATABASE" | sort | tr "\\n" " "'
		writeFileSync(join(root, 'names.sh'), `${names}\n`)
		const setup = render(await compile(ownedApp({ runtime: { owned: runtime } })))
		const commands = mapping(setup['build'])['buildCommands']
		if (!Array.isArray(commands)) throw new Error('expected build commands')
		mkdirSync(join(root, 'fabrika'))
		for (const command of commands.slice(2)) {
			if (typeof command !== 'string') throw new Error('expected a command')
			expect((await run(root, command, {})).code).toBe(0)
		}
		const runSection = mapping(setup['run'])
		const [init] = Array.isArray(runSection['initCommands']) ? runSection['initCommands'] : []
		if (typeof init !== 'string' || typeof runSection['start'] !== 'string') throw new Error('expected an init command and a start')
		return { root, init, start: runSection['start'] }
	}

	const PRINTING: ZeropsOwnedRuntime = { ...OWNED_RUNTIME, migrate: 'sh names.sh', start: 'sh names.sh' }

	test('migrate gets the migrating login, and start the serving login only', async () => {
		const { root, init, start } = await built(PRINTING)
		const migrated = await run(root, init, SERVICE_ENVIRONMENT)
		expect(migrated.code).toBe(0)
		expect(migrated.stdout.trim().split(' ')).toContain('FABRIKA_APP_DATABASE_URL')

		const started = await run(root, start, SERVICE_ENVIRONMENT)
		expect(started.code).toBe(0)
		expect(started.stdout.trim().split(' ')).toEqual(['FABRIKA_APP_RUNTIME_DATABASE_URL'])
	})

	test("after a login is renamed, the earlier login's password, kept on the service, leaves the server's environment too", async () => {
		const renamed: ZeropsOwnedRuntime = { ...PRINTING, logins: { migrate: 'shop_owner', serve: 'shop_server' } }
		const { root, start } = await built(renamed)
		const started = await run(root, start, {
			...SERVICE_ENVIRONMENT,
			FABRIKA_APP_DATABASE_URL: 'postgresql://shop_owner:o@shopdb:5432/db',
			FABRIKA_APP_RUNTIME_DATABASE_URL: 'postgresql://shop_server:s@shopdb:5432/db',
			FABRIKA_DATABASE_SHOP_OWNER_PASSWORD: 'o',
			FABRIKA_DATABASE_SHOP_SERVER_PASSWORD: 's',
		})
		expect(started.code).toBe(0)
		expect(started.stdout.trim().split(' ')).toEqual(['FABRIKA_APP_RUNTIME_DATABASE_URL'])
	})

	test('the variables the start script strips are exactly the names an owned application may not author', async () => {
		const { root, start } = await built(PRINTING)
		const candidates = [
			'FABRIKA_DATABASE_SHOP_OLD_PASSWORD',
			'FABRIKA_DATABASE_X_PASSWORD',
			'FABRIKA_DATABASE_X_PASSWORDA_PASSWORD',
			'FABRIKA_DATABASE__PASSWORD',
			'FABRIKA_DATABASE_PASSWORD',
			'FABRIKA_DATABASE_1_PASSWORD',
			'FABRIKA_DATABASE_Xa_PASSWORD',
			'FABRIKA_DATABASE_X_PASSWORD_URL',
			'FABRIKA_DATABASE_REGION',
		]
		const started = await run(root, start, { ...SERVICE_ENVIRONMENT, ...Object.fromEntries(candidates.map((name) => [name, 'x'])) })
		expect(started.code).toBe(0)
		const kept = started.stdout.trim().split(' ')
		expect(kept).toEqual([
			'FABRIKA_APP_RUNTIME_DATABASE_URL',
			'FABRIKA_DATABASE_1_PASSWORD',
			'FABRIKA_DATABASE_PASSWORD',
			'FABRIKA_DATABASE_REGION',
			'FABRIKA_DATABASE_X_PASSWORD_URL',
			'FABRIKA_DATABASE_Xa_PASSWORD',
			'FABRIKA_DATABASE__PASSWORD',
		])
		for (const name of candidates) expect(isOwnedDatabaseVariableName(name)).toBe(!kept.includes(name))
	})

	test('without awk the start script fails before the server starts, so no login password reaches it', async () => {
		const { root, start } = await built({ ...PRINTING, start: '/bin/echo started' })
		// The shell itself by its absolute path: only awk is missing.
		const script = `/bin/sh ${root}/fabrika/owned-start.generated.sh`
		expect(start).toBe('sh /var/www/fabrika/owned-start.generated.sh')
		const started = await run(root, script, { ...SERVICE_ENVIRONMENT, FABRIKA_DATABASE_SHOP_OLD_PASSWORD: 'o', PATH: '' })
		expect(started.code).not.toBe(0)
		expect(started.stdout).toBe('')
		// With awk on the path the same script starts the server.
		expect((await run(root, start, SERVICE_ENVIRONMENT)).stdout).toBe('started\n')
	})

	test('a failing migrate fails the init command, so the container never starts', async () => {
		const { root, init } = await built({ ...PRINTING, migrate: 'false' })
		expect((await run(root, init, SERVICE_ENVIRONMENT)).code).not.toBe(0)
	})
})
