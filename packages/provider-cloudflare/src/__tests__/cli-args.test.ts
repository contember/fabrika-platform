import { contractDigest } from '@fabrika/auth-core'
import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notesArtifact } from '../../../auth-core/src/__tests__/fixtures/notes-artifact'
import { parseCloudflareArgs, platformComponents } from '../cli-args'
import { RUNNER_ROLLOUT_GRACE_S } from '../code-update'
import {
	controlValues,
	parseApplicationObjectsEnvironment,
	parseCrossOrigins,
	parseFilesLocationEnvironment,
	parseIamService,
	parseInstallationApps,
	parseMcpClients,
	parseReturnOrigins,
	parseStateNamespaces,
	readApprovedAccess,
	readDeployValues,
} from '../command'
import type { RunnerApprovedAccess } from '../runner-protocol'

describe('controlValues', () => {
	test("the executor hands the deploy the location hint and the trace rate Control's job carried, and nothing unset", () => {
		const names = ['FABRIKA_CLOUDFLARE_LOCATION_HINT', 'FABRIKA_CLOUDFLARE_TRACE_SAMPLING'] as const
		const saved = names.map((name) => [name, process.env[name]] as const)
		try {
			for (const name of names) delete process.env[name]
			expect(controlValues()).not.toHaveProperty('locationHint')
			process.env['FABRIKA_CLOUDFLARE_LOCATION_HINT'] = 'eeur'
			process.env['FABRIKA_CLOUDFLARE_TRACE_SAMPLING'] = '0.25'
			expect(controlValues()).toMatchObject({ locationHint: 'eeur', traceSampling: 0.25 })
			process.env['FABRIKA_CLOUDFLARE_LOCATION_HINT'] = 'mars'
			expect(() => controlValues()).toThrow('FABRIKA_CLOUDFLARE_LOCATION_HINT must be one of')
		} finally {
			for (const [name, value] of saved) {
				if (value === undefined) delete process.env[name]
				else process.env[name] = value
			}
		}
	})

	test("the executor hands the deploy the file retention Control's job carried, the 60-day default when unset, and refuses one out of bounds", () => {
		const saved = process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS']
		try {
			delete process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS']
			expect(controlValues().fileRetentionDays).toBe(60)
			process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS'] = '90'
			expect(controlValues().fileRetentionDays).toBe(90)
			process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS'] = '29'
			expect(() => controlValues()).toThrow('FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS must be a whole number of days from 30 to 365')
		} finally {
			if (saved === undefined) delete process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS']
			else process.env['FABRIKA_CLOUDFLARE_FILE_RETENTION_DAYS'] = saved
		}
	})

	test('the executor hands the deploy that its version verifies a dump only when the runner says so', () => {
		const saved = process.env['FABRIKA_RUNNER_VERIFIES_DUMP']
		try {
			delete process.env['FABRIKA_RUNNER_VERIFIES_DUMP']
			expect(controlValues()).not.toHaveProperty('verifiesDump')
			process.env['FABRIKA_RUNNER_VERIFIES_DUMP'] = 'true'
			expect(controlValues()).toMatchObject({ verifiesDump: true })
		} finally {
			if (saved === undefined) delete process.env['FABRIKA_RUNNER_VERIFIES_DUMP']
			else process.env['FABRIKA_RUNNER_VERIFIES_DUMP'] = saved
		}
	})

	test('the executor hands the deploy where a relocation moved the files bucket, nothing when unset, and refuses anything else', () => {
		const saved = process.env['FABRIKA_RUNNER_FILES_LOCATION']
		try {
			delete process.env['FABRIKA_RUNNER_FILES_LOCATION']
			expect(controlValues()).not.toHaveProperty('filesLocation')
			process.env['FABRIKA_RUNNER_FILES_LOCATION'] = 'eeur'
			expect(controlValues()).toMatchObject({ filesLocation: 'eeur' })
			process.env['FABRIKA_RUNNER_FILES_LOCATION'] = 'mars'
			expect(() => controlValues()).toThrow('FABRIKA_RUNNER_FILES_LOCATION is neither an R2 location hint nor a data jurisdiction')
		} finally {
			if (saved === undefined) delete process.env['FABRIKA_RUNNER_FILES_LOCATION']
			else process.env['FABRIKA_RUNNER_FILES_LOCATION'] = saved
		}
	})
})

describe('parseCloudflareArgs', () => {
	test("reads the installation's resource-name prefix the runner passes", () => {
		expect(parseCloudflareArgs(['deploy', '--env=prod', '--bundle=/b', '--name-prefix=stg-']).namePrefix).toBe('stg-')
		expect(parseCloudflareArgs(['build', '--env=prod', '--out=/o']).namePrefix).toBeUndefined()
	})

	test('parses a provider deploy', () => {
		expect(parseCloudflareArgs(['deploy', '--env=stage', '--config=app.ts', '--managed-var=FABRIKA_RELEASE', '--dry-run'])).toEqual({
			command: 'deploy',
			subcommand: undefined,
			namePrefix: undefined,
			env: 'stage',
			config: 'app.ts',
			runnerConfig: undefined,
			workerConfig: undefined,
			componentConfig: undefined,
			managedVarNames: ['FABRIKA_RELEASE'],
			out: undefined,
			bundle: undefined,
			domain: undefined,
			access: undefined,
			values: undefined,
			fetchTools: false,
			dryRun: true,
			help: false,
		})
		expect(() => parseCloudflareArgs(['deploy', '--managed-var=not-valid'])).toThrow('Invalid --managed-var name')
	})

	test('parses the isolated build and the deploy of its bundle', () => {
		const build = parseCloudflareArgs(['build', '--env=stage', '--out=/w/out', '--domain=app.example.com', '--access=/w/a.json', '--values=/w/v.json'])
		expect([build.command, build.out, build.domain, build.access, build.values]).toEqual([
			'build',
			'/w/out',
			'app.example.com',
			'/w/a.json',
			'/w/v.json',
		])
		const deploy = parseCloudflareArgs(['deploy', '--env=stage', '--bundle=/w/bundle'])
		expect([deploy.command, deploy.bundle]).toEqual(['deploy', '/w/bundle'])
	})

	test('reads the single-component platform form', () => {
		const args = parseCloudflareArgs(['platform', 'deploy', '--env=prod', '--component-config=fabrika.config.ts'])
		expect(args.componentConfig).toBe('fabrika.config.ts')
		expect(args.runnerConfig).toBeUndefined()
		expect(args.workerConfig).toBeUndefined()
	})

	test("keeps platform components in dependency order; only the runner defers its objects' code update, by its rollout grace", () => {
		expect(platformComponents({ runnerConfig: 'runner.ts', workerConfig: 'control.ts', componentConfig: undefined })).toEqual([
			{ label: 'runner', configPath: 'runner.ts', codeUpdateDelay: RUNNER_ROLLOUT_GRACE_S },
			{ label: 'control', configPath: 'control.ts' },
		])
	})

	test('the single-component form deploys exactly the config it names', () => {
		expect(platformComponents({ runnerConfig: undefined, workerConfig: undefined, componentConfig: 'packages/iam/fabrika.config.ts' }))
			.toEqual([{ label: 'packages/iam/fabrika.config.ts', configPath: 'packages/iam/fabrika.config.ts' }])
	})

	test('the two forms cannot be combined, and neither can be missing', () => {
		expect(() => platformComponents({ runnerConfig: 'runner.ts', workerConfig: 'control.ts', componentConfig: 'iam.ts' }))
			.toThrow('cannot be combined')
		expect(() => platformComponents({ runnerConfig: 'runner.ts', workerConfig: undefined, componentConfig: 'iam.ts' }))
			.toThrow('cannot be combined')
		expect(() => platformComponents({ runnerConfig: undefined, workerConfig: undefined, componentConfig: undefined }))
			.toThrow('Missing --runner-config=<path> (or --component-config=<path>)')
		expect(() => platformComponents({ runnerConfig: 'runner.ts', workerConfig: undefined, componentConfig: undefined }))
			.toThrow('Missing --worker-config=<path>')
	})
})

describe('parseReturnOrigins', () => {
	test('decodes the control plane projection out of the deploy environment', () => {
		expect(parseReturnOrigins('https://app.example.com,https://stage.app.example.com')).toEqual([
			'https://app.example.com',
			'https://stage.app.example.com',
		])
		expect(parseReturnOrigins(' https://app.example.com , ')).toEqual(['https://app.example.com'])
	})

	test('an absent or empty value leaves IAM alone rather than clearing it', () => {
		expect(parseReturnOrigins(undefined)).toBeUndefined()
		expect(parseReturnOrigins('')).toBeUndefined()
		expect(parseReturnOrigins(' , ')).toBeUndefined()
	})
})

describe('parseInstallationApps', () => {
	test('decodes the registry the runner writes, one deployment per `<app>@<env>`', () => {
		expect(parseInstallationApps('["notes@prod","crm@stage"]')).toEqual([{ app: 'notes', env: 'prod' }, { app: 'crm', env: 'stage' }])
		expect(parseInstallationApps('[]')).toEqual([])
		expect(parseInstallationApps(undefined)).toBeUndefined()
	})

	test('anything malformed fails the deploy rather than dropping the refusal it feeds', () => {
		expect(() => parseInstallationApps('notes@prod')).toThrow('FABRIKA_INSTALLATION_APPS is not a JSON array')
		expect(() => parseInstallationApps('{"notes":"prod"}')).toThrow('is not a JSON array of strings')
		expect(() => parseInstallationApps('["notes"]')).toThrow('holds `notes`, which is not `<app>@<env>`')
	})
})

describe('parseStateNamespaces', () => {
	test('decodes the custom state namespaces the runner writes, each with the application it belongs to', () => {
		expect(parseStateNamespaces('[{"deployment":"notes@prod","namespace":"notes-shared-state"}]')).toEqual([
			{ app: 'notes', namespace: 'notes-shared-state' },
		])
		expect(parseStateNamespaces(undefined)).toBeUndefined()
	})

	test('anything malformed fails the deploy rather than dropping the refusal it feeds', () => {
		expect(() => parseStateNamespaces('notes')).toThrow('FABRIKA_INSTALLATION_STATE_NAMESPACES is not a JSON array')
		expect(() => parseStateNamespaces('["notes-state"]')).toThrow('is not a JSON array of `{ deployment, namespace }`')
		expect(() => parseStateNamespaces('[{"deployment":"notes@prod","namespace":""}]')).toThrow('is not a JSON array of `{ deployment, namespace }`')
		expect(() => parseStateNamespaces('[{"deployment":"notes","namespace":"x"}]')).toThrow('holds `notes`, which is not `<app>@<env>`')
	})
})

describe('parseIamService', () => {
	test('reads the Worker name the runner writes; absent or empty is none, and a malformed one fails the deploy', () => {
		expect(parseIamService('prod-fabrika-iam')).toBe('prod-fabrika-iam')
		expect(parseIamService(undefined)).toBeUndefined()
		expect(parseIamService('')).toBeUndefined()
		for (const raw of ['Prod', 'prod iam', '-prod', 'prod/iam']) {
			expect(() => parseIamService(raw)).toThrow('FABRIKA_IAM_SERVICE is not a Worker name')
		}
	})
})

describe('parseCrossOrigins', () => {
	test("decodes the environment's list the runner writes; absent or empty is none", () => {
		expect(parseCrossOrigins('["https://partner.example.org","http://localhost:5173"]')).toEqual([
			'https://partner.example.org',
			'http://localhost:5173',
		])
		expect(parseCrossOrigins('[]')).toBeUndefined()
		expect(parseCrossOrigins('')).toBeUndefined()
		expect(parseCrossOrigins(undefined)).toBeUndefined()
	})

	test('anything malformed fails the deploy', () => {
		expect(() => parseCrossOrigins('https://partner.example.org')).toThrow('FABRIKA_CROSS_ORIGINS is not a JSON array')
		expect(() => parseCrossOrigins('[42]')).toThrow('is not a JSON array of strings')
	})
})

describe('parseMcpClients', () => {
	test('decodes the clients the runner writes; absent or empty is none, and another value fails the deploy', () => {
		expect(parseMcpClients('cli')).toBe('cli')
		expect(parseMcpClients('')).toBeUndefined()
		expect(parseMcpClients(undefined)).toBeUndefined()
		expect(() => parseMcpClients('connectors')).toThrow('FABRIKA_MCP_CLIENTS names no clients this release knows')
	})
})

describe('parseApplicationObjectsEnvironment', () => {
	test('decodes the pointer the runner writes; absent or empty leaves the defaults', () => {
		expect(parseApplicationObjectsEnvironment('{"object":"application-x","objects":["application","rehearsal","application-x"]}')).toEqual({
			object: 'application-x',
			objects: ['application', 'rehearsal', 'application-x'],
		})
		expect(parseApplicationObjectsEnvironment('')).toBeUndefined()
		expect(parseApplicationObjectsEnvironment(undefined)).toBeUndefined()
	})

	test('a pointer the application would refuse fails the deploy rather than move ordinary traffic', () => {
		expect(() => parseApplicationObjectsEnvironment('application')).toThrow('FABRIKA_RUNNER_APPLICATION_OBJECTS is not JSON')
		const refused = [
			{ object: 'application-x', objects: ['application'] },
			{ object: 'Application', objects: ['Application'] },
			{ object: 'a', objects: ['a', 'a'] },
			{ object: 'a', objects: Array.from({ length: 17 }, (_, index) => (index === 0 ? 'a' : `b${index}`)) },
			{ object: 'a', objects: ['a'], extra: true },
		]
		for (const value of refused) {
			expect(() => parseApplicationObjectsEnvironment(JSON.stringify(value))).toThrow('is not a serving object and its object list')
		}
	})
})

describe('parseFilesLocationEnvironment', () => {
	test('decodes where a relocation moved the files bucket; absent or empty binds the original one', () => {
		expect(parseFilesLocationEnvironment('eeur')).toBe('eeur')
		expect(parseFilesLocationEnvironment('eu')).toBe('eu')
		expect(parseFilesLocationEnvironment('')).toBeUndefined()
		expect(parseFilesLocationEnvironment(undefined)).toBeUndefined()
	})

	test('anything but a location hint or a data jurisdiction fails the deploy rather than bind another bucket', () => {
		for (const raw of ['EEUR', ' eeur', 'EU', 'us', 'eeur-x', '../eeur']) {
			expect(() => parseFilesLocationEnvironment(raw)).toThrow('FABRIKA_RUNNER_FILES_LOCATION is neither an R2 location hint nor a data jurisdiction')
		}
	})
})

describe('readApprovedAccess', () => {
	const roots: string[] = []
	afterAll(async () => {
		for (const root of roots) await rm(root, { recursive: true, force: true })
	})
	const accessFile = async (contents: string): Promise<string> => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-access-'))
		roots.push(root)
		const path = join(root, 'run.access.json')
		await writeFile(path, contents)
		return path
	}

	test('reads the access the runner wrote, and nothing outside a runner', async () => {
		const access: RunnerApprovedAccess = { kind: 'contract', contract: notesArtifact, contractDigest: contractDigest(notesArtifact) }
		expect(await readApprovedAccess(await accessFile(JSON.stringify(access)))).toEqual(access)
		// What a Control from before applications without a contract were refused could still send.
		const artifact = { kind: 'artifact', digest: `sha256:${'a'.repeat(64)}`, protected: true }
		await expect(readApprovedAccess(await accessFile(JSON.stringify(artifact)))).rejects.toThrow('does not hold the access Control approved')
		await expect(readApprovedAccess(await accessFile('{"kind":"artifact"}'))).rejects.toThrow('does not hold the access Control approved')
		expect(await readApprovedAccess(undefined)).toBeUndefined()
	})

	test('carries the framework and the checker release Control names, and refuses one that is not a release', async () => {
		const access: RunnerApprovedAccess = {
			kind: 'contract',
			contract: notesArtifact,
			contractDigest: contractDigest(notesArtifact),
			framework: '0.9.0-dev.13',
			checker: '0.9.1',
		}
		expect(await readApprovedAccess(await accessFile(JSON.stringify(access)))).toEqual(access)
		await expect(readApprovedAccess(await accessFile(JSON.stringify({ ...access, checker: '0.9.1 && id' })))).rejects.toThrow(
			'does not hold the access Control approved',
		)
	})

	test('an unreadable or malformed file fails the deploy rather than falling back to the checkout', async () => {
		await expect(readApprovedAccess('/nonexistent/run.access.json')).rejects.toThrow('does not name a readable JSON file')
		const forged = { kind: 'contract', contract: notesArtifact, contractDigest: 'sha256:other' }
		await expect(readApprovedAccess(await accessFile(JSON.stringify(forged)))).rejects.toThrow('does not hold the access Control approved')
	})
})

describe('readDeployValues', () => {
	const roots: string[] = []
	afterAll(async () => {
		for (const root of roots) await rm(root, { recursive: true, force: true })
	})
	const valuesFile = async (contents: string): Promise<string> => {
		const root = await mkdtemp(join(tmpdir(), 'fabrika-values-'))
		roots.push(root)
		const path = join(root, 'run.values.json')
		await writeFile(path, contents)
		return path
	}

	test("a runner's file is the only source of authored values: the process environment is never read", async () => {
		const lookup = await readDeployValues(await valuesFile('{"BUN_OPTIONS":"dummy-bun-options","__proto__":"dummy-proto","API_KEY":"dummy"}'))
		expect(lookup('BUN_OPTIONS')).toBe('dummy-bun-options')
		expect(lookup('__proto__')).toBe('dummy-proto')
		expect(lookup('API_KEY')).toBe('dummy')
		// Set in this process, absent from the file.
		expect(process.env['PATH']).toBeDefined()
		expect(lookup('PATH')).toBeUndefined()
		expect(lookup('toString')).toBeUndefined()
	})

	test('outside a runner, authored values come from the environment', async () => {
		const lookup = await readDeployValues(undefined)
		expect(lookup('PATH')).toBe(process.env['PATH'])
	})

	test('an unreadable or malformed file fails the deploy, and no value reaches the message', async () => {
		await expect(readDeployValues('/nonexistent/run.values.json')).rejects.toThrow('does not name a readable JSON file')
		await expect(readDeployValues(await valuesFile('["dummy-secret"]'))).rejects.toThrow('does not hold an object of names to values')
		const nested = readDeployValues(await valuesFile('{"API_KEY":{"value":"dummy-secret"}}'))
		await expect(nested).rejects.toThrow('does not hold an object of names to values')
		await expect(nested).rejects.not.toThrow('dummy-secret')
	})
})
