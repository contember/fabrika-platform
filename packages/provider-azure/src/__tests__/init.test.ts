// `platform init` on Azure: the installation's record read before GitHub is touched; the repository, its OIDC subject, the
// deployer for its ids, the Environment's four variables and no secret, the reviewer asked for, and the first run; a
// declined question stops what follows; and the sidecar's files, whose workflow holds no secret and pins every action.

import { type Confirmations, type EnvironmentConfig, readPinnedTag, type SidecarGithub } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { DeployInput } from '../azure/deployments'
import { installationCli } from '../installation'
import { type AzureCoordinates, readAzureCoordinates } from '../installation/coordinates'
import { type AzureInitClients, parseAzureInitArgs, runAzureInit } from '../installation/init'
import { AZURE_RECORD_SECRET, encodeAzureRecord } from '../installation/record'
import { AZURE_SIDECAR_FILES, azureCoordinatesFile, materializeAzureSidecar, renderAzureSidecarWorkflow } from '../installation/sidecar'

const COORDINATES: AzureCoordinates = {
	subscriptionId: '00000000-1111-4222-8333-444444444444',
	resourceGroup: 'fabrika-prod',
	platformResourceGroup: 'fabrika-prod-platform',
	location: 'germanywestcentral',
	registry: 'fabrikaprod',
	virtualNetwork: 'fabrika',
	databaseServer: 'fabrikaprod-platform',
	storageAccount: 'fabrikaprod',
	filesAccount: 'fabrikaprodfiles',
	keyVaultPrefix: 'fabrikaprod',
	control: {
		clientId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
		identityId:
			'/subscriptions/00000000-1111-4222-8333-444444444444/resourceGroups/fabrika-prod-platform/providers/Microsoft.ManagedIdentity/userAssignedIdentities/fabrika-control',
	},
}
const REPO = 'acme/fabrika-azure'
const BASE_IMAGE = `docker.io/oven/bun@sha256:${'b'.repeat(64)}`
const ARGV = ['--coordinates=outputs.json', `--repo=${REPO}`, '--tag=v0.9.0', `--base-image=${BASE_IMAGE}`]
const DEPLOYER = { clientId: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', tenantId: '11111111-2222-4333-8444-555555555555' }
const NONE = { values: {}, secrets: [] }
const RECORD = encodeAzureRecord({
	environment: 'production',
	hosts: { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' },
	mcp: false,
	bringUp: { iam: NONE, control: NONE, operations: NONE, proxy: NONE },
})
const VALUES = { repo: REPO, coordinates: COORDINATES, environment: 'production', fabrikaRef: 'v0.9.0' }

async function inTemp<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-azure-init-'))
	try {
		return await body(dir)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

/** `init` in `dir`, whose repository pins `pin`, with `answers` to its questions in order and yes to the rest. */
async function init(
	dir: string,
	{ answers = [], pin = 'v0.9.0', record = RECORD, tag = 'v0.9.0' }: {
		answers?: readonly boolean[]
		pin?: string
		record?: string | null
		/** The checkout's tag; `null` for none. */
		tag?: string | null
	} = {},
) {
	const logged: string[] = []
	const calls: string[] = []
	const environments: Omit<EnvironmentConfig, 'onProtection'>[] = []
	const deployed: DeployInput[] = []
	const actions: string[] = []
	let asked = 0
	const confirmations: Confirmations = { confirm: () => Promise.resolve(answers[asked++] ?? true) }
	const github: SidecarGithub = {
		repositoryExists: () => Promise.resolve(false),
		// The files themselves are the sidecar's own test below.
		scaffold: async ({ repo, files }) => {
			calls.push(`scaffold ${repo} ${files.length}`)
			await Bun.write(join(dir, 'fabrika.ref'), `${pin}\n`)
			return { dir, created: true, branchProtection: { applied: true, command: '' } }
		},
		repositoryIds: () => Promise.resolve({ ownerId: '7654321', repositoryId: '123456789' }),
		setSubjectClaims: (repo, claims) => {
			calls.push(`subject ${repo} ${claims.join(',')}`)
			return Promise.resolve()
		},
		configureEnvironment: ({ onProtection, ...config }) => {
			calls.push(`environment ${config.environment}`)
			environments.push(config)
			onProtection?.({ applied: true, command: '' })
			return Promise.resolve()
		},
		triggerWorkflow: (repo) => {
			calls.push(`trigger ${repo}`)
			return Promise.resolve()
		},
	}
	const clients: AzureInitClients = {
		setupVault: {
			readSecret: (name) => Promise.resolve(name === AZURE_RECORD_SECRET && record !== null ? { value: record, version: '0'.repeat(32) } : null),
		},
		deployments: {
			deploy: (input) => {
				calls.push(`deploy ${input.name}`)
				deployed.push(input)
				return Promise.resolve()
			},
		},
		deployer: () => Promise.resolve(DEPLOYER),
	}
	const run = runAzureInit({
		options: parseAzureInitArgs(ARGV, {}, dir),
		coordinates: COORDINATES,
		tokensFor: () => ({ token: () => Promise.resolve('a-token') }),
		clients: () => clients,
		github,
		confirmations,
		checkedOutTag: () => Promise.resolve(tag ?? undefined),
		log: (line) => void logged.push(line),
		action: (title, lines) => void actions.push(title, ...lines),
	})
	return { result: await run.catch((error: unknown) => error), calls, environments, deployed, actions, logged }
}

describe('platform init on Azure', () => {
	test('the repository, its subject, the deployer for its ids, the Environment with no secret, the reviewer, the first run', async () => {
		await inTemp(async (dir) => {
			const { result, calls, environments, deployed, actions } = await init(dir)
			expect(result).toEqual({ triggered: true })
			expect(calls).toEqual([
				`scaffold ${REPO} 5`,
				`subject ${REPO} repository_owner_id,repository_id,context`,
				'deploy fabrika-deployer',
				'environment production',
				`trigger ${REPO}`,
			])
			expect(JSON.stringify(deployed[0]?.template)).toContain('repository_owner_id:7654321:repository_id:123456789:environment:production')
			expect(environments).toEqual([{
				repo: REPO,
				environment: 'production',
				secrets: {},
				vars: {
					FABRIKA_AZURE_DEPLOYER_CLIENT_ID: DEPLOYER.clientId,
					FABRIKA_AZURE_TENANT_ID: DEPLOYER.tenantId,
					FABRIKA_AZURE_SUBSCRIPTION_ID: COORDINATES.subscriptionId,
					FABRIKA_AZURE_BASE_IMAGE: BASE_IMAGE,
				},
			}])
			expect(actions.join('\n')).toContain(`gh api -X PUT repos/${REPO}/environments/production`)
		})
	})

	test('no installation is refused before GitHub is touched, and a declined question stops what follows', async () => {
		await inTemp(async (dir) => {
			const none = await init(dir, { record: null })
			expect(String(none.result)).toContain('fabrikaprod-setup has no installation-record')
			expect(none.calls).toEqual([])
			const steps = [0, 1, 3, 4]
			for (const [declined, made] of steps.entries()) {
				const { result, calls } = await init(dir, { answers: [...Array.from({ length: declined }, () => true), false] })
				expect({ declined, result, made: calls.length }).toEqual({ declined, result: declined === 3 ? { triggered: false } : null, made })
			}
		})
	})

	test('an older pin is kept and no run is started', async () => {
		await inTemp(async (dir) => {
			const { result, calls } = await init(dir, { pin: 'v0.8.0' })
			expect(result).toEqual({ triggered: false })
			expect(calls).not.toContain(`trigger ${REPO}`)
		})
	})

	test('a tag that is not the checkout’s is warned about, and the operator is told Azure needs a while', async () => {
		await inTemp(async (dir) => {
			const same = await init(dir)
			expect(same.logged.join('\n')).not.toContain('WARNING')
			expect(same.actions.join('\n')).toContain('wait and run the workflow again')
			expect((await init(dir, { tag: 'v0.10.0' })).logged.join('\n')).toContain('this checkout is at v0.10.0, not v0.9.0')
			expect((await init(dir, { tag: null })).logged.join('\n')).toContain('this checkout is at no release tag, not v0.9.0')
		})
	})

	test('its arguments', () => {
		expect(parseAzureInitArgs([...ARGV, '--yes'], {}, '/work')).toEqual({
			coordinatesFile: 'outputs.json',
			repo: REPO,
			checkoutDir: '/work/fabrika-azure-fabrika-azure',
			fabrikaRef: 'v0.9.0',
			baseImage: BASE_IMAGE,
			unattended: true,
		})
		const refused = (flag: string, value: string) =>
			expect(() => parseAzureInitArgs([...ARGV.filter((argument) => !argument.startsWith(`${flag}=`)), `${flag}=${value}`], {}, '/work'))
		refused('--repo', 'acme').toThrow('--repo is not <owner>/<name>')
		refused('--tag', 'main').toThrow()
		refused('--base-image', 'oven/bun:latest').toThrow('--base-image is not an image by digest')
		refused('--email', 'a@example.com').toThrow('`--email` is not an argument of this command')
		for (const flag of ['--repo', '--tag', '--checkout']) expect(installationCli.usage).toContain(flag)
	})
})

describe("the sidecar's files", () => {
	const workflowSchema = z.object({
		permissions: z.object({}).strict(),
		jobs: z.object({
			upgrade: z.object({
				environment: z.string(),
				permissions: z.record(z.string(), z.string()),
				steps: z.array(z.object({ id: z.string().optional(), uses: z.string().optional(), run: z.string().optional() })),
			}),
		}).strict(),
	})

	test('the workflow signs in by OIDC in the Environment, holds no secret, and every action is pinned by commit', async () => {
		const workflow = await renderAzureSidecarWorkflow(VALUES)
		// Every placeholder replaced; GitHub's own `${{ … }}` expressions stay.
		expect(workflow).not.toMatch(/(?<!\$)\{\{/)
		expect(workflow).not.toContain('secrets.')
		const { upgrade } = workflowSchema.parse(Bun.YAML.parse(workflow)).jobs
		expect(upgrade).toMatchObject({ environment: 'production', permissions: { contents: 'read', 'id-token': 'write' } })
		const actions = upgrade.steps.flatMap(({ uses }) => uses ?? [])
		expect(actions.map((uses) => uses.split('@')[0])).toEqual(['actions/checkout', 'oven-sh/setup-bun', 'azure/login'])
		// Each at a commit, with the version it is beside it.
		expect(workflow.match(/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/gm)).toHaveLength(actions.length)
		const scripts = upgrade.steps.flatMap(({ run }) => run ?? [])
		// A value reaches a script only through `env:`, and no dependency's script runs.
		for (const script of scripts) expect(script).not.toContain('${{')
		expect(scripts).toContain('bun install --frozen-lockfile --ignore-scripts')
		expect(scripts).toContain('bun packages/cli/src/index.ts platform upgrade --provider=azure --yes')
		// What `init` writes to the Environment is what the workflow reads.
		expect([...new Set([...workflow.matchAll(/vars\.(\w+)/g)].map(([, name]) => name))].sort()).toEqual([
			'FABRIKA_AZURE_BASE_IMAGE',
			'FABRIKA_AZURE_DEPLOYER_CLIENT_ID',
			'FABRIKA_AZURE_SUBSCRIPTION_ID',
			'FABRIKA_AZURE_TENANT_ID',
		])
	})

	test("the pin's check at run time is the one AWS's workflow makes", async () => {
		const check = (workflow: string): string | undefined => /grep -Eq '(\^v[^']+)'/.exec(workflow)?.[1]
		const pattern = check(await renderAzureSidecarWorkflow(VALUES))
		expect(pattern).toBeDefined()
		expect(pattern).toBe(check(await Bun.file(new URL('../../../provider-aws/src/installation/templates/platform.yml', import.meta.url)).text()))
	})

	test('the coordinates are the ones an upgrade reads', () => {
		expect(readAzureCoordinates(azureCoordinatesFile(COORDINATES))).toEqual(COORDINATES)
	})

	test('a refresh rewrites its files and keeps the pin', async () => {
		await inTemp(async (dir) => {
			await materializeAzureSidecar(dir, VALUES)
			for (const file of AZURE_SIDECAR_FILES) expect({ file, exists: await Bun.file(join(dir, file)).exists() }).toEqual({ file, exists: true })
			expect(await Bun.file(join(dir, 'README.md')).text()).toContain('**Add a required reviewer**')
			await materializeAzureSidecar(dir, { ...VALUES, fabrikaRef: 'v0.10.0', coordinates: { ...COORDINATES, registry: 'fabrikaother' } })
			expect(await readPinnedTag(dir)).toBe('v0.9.0')
			expect(readAzureCoordinates(await Bun.file(join(dir, 'coordinates.json')).text()).registry).toBe('fabrikaother')
		})
	})
})
