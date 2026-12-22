// `platform init` on Google Cloud: the installation's credentials read before GitHub is touched; the repository, its OIDC
// subject, the deployer opened to its ids alone, the Environment's three variables and no secret, the reviewer asked for,
// and the first run; a declined question stops what follows; and the sidecar's files, whose workflow holds no secret and
// pins every action.

import { type Confirmations, type EnvironmentConfig, readPinnedTag, type SidecarGithub } from '@fabrika/installation-init'
import { describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { admitIdentity, identityPrincipal } from '../google/iam'
import { readGcpCoordinates } from '../installation/coordinates'
import { installationCli } from '../installation/index'
import { parseGcpInitArgs, runGcpInit } from '../installation/init'
import { encodeGcpCredentials, generateGcpCredentials } from '../installation/platform-credentials'
import { GCP_SIDECAR_FILES, gcpCoordinatesFile, materializeGcpSidecar, renderGcpSidecarWorkflow } from '../installation/sidecar'
import { COORDINATES } from './helpers/coordinates'
import { fakeGoogle } from './helpers/fake-google'

const REPO = 'acme/fabrika-gcp'
const BASE_IMAGE = `docker.io/oven/bun@sha256:${'b'.repeat(64)}`
const ARGV = ['--coordinates=outputs.json', `--repo=${REPO}`, '--tag=v0.9.0', `--base-image=${BASE_IMAGE}`]
const VALUES = { repo: REPO, coordinates: COORDINATES, environment: 'production', fabrikaRef: 'v0.9.0' }
const SUBJECT = 'repository_owner_id:7654321:repository_id:123456789:environment:production'
const PRINCIPAL = `principal://iam.googleapis.com/${COORDINATES.deployer.identityPool}/subject/${SUBJECT}`
const DOCUMENT = encodeGcpCredentials({
	choices: {
		environment: 'production',
		hosts: { iam: 'id.apps.example.com', control: 'console.apps.example.com', operations: 'ops.apps.example.com' },
		mcp: false,
		authentication: { passwordEnabled: true },
		email: { kind: 'none' },
	},
	generated: generateGcpCredentials(),
})

async function inTemp<T>(body: (dir: string) => Promise<T>): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), 'fabrika-gcp-init-'))
	try {
		return await body(dir)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

interface Played {
	/** The answers to its questions in order, and yes to the rest. */
	readonly answers?: readonly boolean[]
	/** What the repository's `fabrika.ref` holds. */
	readonly pin?: string
	readonly document?: string | null
	/** The checkout's tag; `null` for none. */
	readonly tag?: string | null
	/** Whom the deployer lets in already. */
	readonly before?: readonly string[]
}

async function init(dir: string, { answers = [], pin = 'v0.9.0', document = DOCUMENT, tag = 'v0.9.0', before = [] }: Played = {}) {
	const logged: string[] = []
	const calls: string[] = []
	const environments: Omit<EnvironmentConfig, 'onProtection'>[] = []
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
	const run = runGcpInit({
		options: parseGcpInitArgs(ARGV, {}, dir),
		coordinates: COORDINATES,
		tokens: { token: () => Promise.resolve('a-token') },
		secrets: {
			readVersion: async (_, version) => (document === null || version === 2 ? null : { number: 1, text: document }),
			addVersion: () => Promise.reject(new Error('no write was expected')),
		},
		admit: (principal) => {
			calls.push(`admit ${principal}`)
			return Promise.resolve(before)
		},
		github,
		confirmations,
		checkedOutTag: () => Promise.resolve(tag ?? undefined),
		log: (line) => void logged.push(line),
		action: (title, lines) => void actions.push(title, ...lines),
	})
	return { result: await run.catch((error: unknown) => error), calls, environments, actions, logged }
}

describe('platform init on Google Cloud', () => {
	test('the repository, its subject, the deployer for its ids, the Environment with no secret, the reviewer, the first run', async () => {
		await inTemp(async (dir) => {
			const { result, calls, environments, actions, logged } = await init(dir, { before: ['principal://earlier'] })
			expect(result).toEqual({ triggered: true })
			expect(calls).toEqual([
				`scaffold ${REPO} 5`,
				`subject ${REPO} repository_owner_id,repository_id,context`,
				`admit ${PRINCIPAL}`,
				'environment production',
				`trigger ${REPO}`,
			])
			expect(environments).toEqual([{
				repo: REPO,
				environment: 'production',
				secrets: {},
				vars: {
					FABRIKA_GCP_IDENTITY_PROVIDER: 'projects/123456789012/locations/global/workloadIdentityPools/fabrika-deployer/providers/github',
					FABRIKA_GCP_DEPLOYER: 'fabrika-deployer@fabrika-prod.iam.gserviceaccount.com',
					FABRIKA_GCP_BASE_IMAGE: BASE_IMAGE,
				},
			}])
			expect(actions.join('\n')).toContain(`gh api -X PUT repos/${REPO}/environments/production`)
			expect(actions.join('\n')).toContain('wait and run the workflow again')
			expect(logged).toContain('gcp: principal://earlier may no longer sign in as the deployer')
		})
	})

	test('no installation is refused before GitHub is touched, and a declined question stops what follows', async () => {
		await inTemp(async (dir) => {
			const none = await init(dir, { document: null })
			expect(String(none.result)).toContain('is empty')
			expect(none.calls).toEqual([])
			for (const [declined, made] of [0, 1, 3, 4].entries()) {
				const { result, calls } = await init(dir, { answers: [...Array.from({ length: declined }, () => true), false] })
				expect({ declined, result, made: calls.length }).toEqual({ declined, result: declined === 3 ? { triggered: false } : null, made })
			}
		})
	})

	test("an older pin is kept and no run is started, and a tag that is not the checkout's is warned about", async () => {
		await inTemp(async (dir) => {
			const { result, calls, logged } = await init(dir, { pin: 'v0.8.0' })
			expect(result).toEqual({ triggered: false })
			expect(calls).not.toContain(`trigger ${REPO}`)
			expect(logged.join('\n')).not.toContain('WARNING')
			expect((await init(dir, { tag: 'v0.10.0' })).logged.join('\n')).toContain('this checkout is at v0.10.0, not v0.9.0')
			expect((await init(dir, { tag: null })).logged.join('\n')).toContain('this checkout is at no release tag, not v0.9.0')
		})
	})

	test('its arguments', () => {
		expect(parseGcpInitArgs([...ARGV, '--yes'], {}, '/work')).toEqual({
			coordinatesFile: 'outputs.json',
			repo: REPO,
			checkoutDir: '/work/fabrika-gcp-fabrika-gcp',
			fabrikaRef: 'v0.9.0',
			baseImage: BASE_IMAGE,
			unattended: true,
		})
		const refused = (flag: string, value: string) =>
			expect(() => parseGcpInitArgs([...ARGV.filter((argument) => !argument.startsWith(`${flag}=`)), `${flag}=${value}`], {}, '/work'))
		refused('--repo', 'acme').toThrow('--repo is not <owner>/<name>')
		refused('--tag', 'main').toThrow()
		refused('--base-image', 'oven/bun:latest').toThrow('--base-image is not an image by digest')
		refused('--email', 'a@example.com').toThrow('`--email` is not an argument of this command')
		for (const flag of ['--repo', '--tag', '--checkout']) expect(installationCli.usage).toContain(flag)
	})
})

describe('who may use an account', () => {
	const { serviceAccount: account, identityPool } = COORDINATES.deployer
	const URL = `https://iam.googleapis.com/v1/projects/${COORDINATES.projectId}/serviceAccounts/${account}`
	const USER = 'roles/iam.workloadIdentityUser'
	const other = { role: 'roles/iam.serviceAccountUser', members: ['user:a@example.com'], condition: { title: 'until', expression: 'true' } }

	async function admitted(policy: Readonly<Record<string, unknown>>) {
		const { options, calls } = fakeGoogle({ [`POST ${URL}:getIamPolicy`]: () => policy, [`POST ${URL}:setIamPolicy`]: () => policy })
		const before = await admitIdentity(options, { projectId: COORDINATES.projectId, account, principal: PRINCIPAL })
		return { before, read: { query: calls[0]?.query, body: calls[0]?.body }, written: calls.slice(1).map(({ body }) => body) }
	}

	test('is the one principal, with every other role as it was, under the etag it was read with', async () => {
		const policy = { version: 1, etag: 'BwY=', bindings: [other, { role: USER, members: ['principal://earlier', PRINCIPAL] }] }
		const { before, read, written } = await admitted(policy)
		expect(before).toEqual(['principal://earlier'])
		// A lower version would be answered without the conditions, and written back so. The call takes no body.
		expect(read).toEqual({ query: { 'options.requestedPolicyVersion': '3' }, body: undefined })
		expect(written).toEqual([{ policy: { version: 3, etag: 'BwY=', bindings: [other, { role: USER, members: [PRINCIPAL] }] } }])
	})

	test('is written on an account nobody uses, and not again', async () => {
		expect((await admitted({ etag: 'ACAB' })).written).toEqual([
			{ policy: { etag: 'ACAB', version: 3, bindings: [{ role: USER, members: [PRINCIPAL] }] } },
		])
		expect((await admitted({ etag: 'BwY=', bindings: [{ role: USER, members: [PRINCIPAL] }] })).written).toEqual([])
	})

	test('is named by a pool and a subject of their forms alone', () => {
		expect(identityPrincipal(identityPool, SUBJECT)).toBe(PRINCIPAL)
		for (
			const [pool, subject] of [['fabrika-deployer', SUBJECT], [identityPool, '*'], [identityPool, 'a/b'], [identityPool, 'a'.repeat(128)]] as const
		) {
			expect(() => identityPrincipal(pool, subject)).toThrow('IAM')
		}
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
		const workflow = await renderGcpSidecarWorkflow(VALUES)
		// Every placeholder replaced; GitHub's own `${{ … }}` expressions stay.
		expect(workflow).not.toMatch(/(?<!\$)\{\{/)
		expect(workflow).not.toContain('secrets.')
		const { upgrade } = workflowSchema.parse(Bun.YAML.parse(workflow)).jobs
		expect(upgrade).toMatchObject({ environment: 'production', permissions: { contents: 'read', 'id-token': 'write' } })
		const actions = upgrade.steps.flatMap(({ uses }) => uses ?? [])
		expect(actions.map((uses) => uses.split('@')[0])).toEqual(['actions/checkout', 'oven-sh/setup-bun', 'google-github-actions/auth'])
		// Each at a commit, with the version it is beside it.
		expect(workflow.match(/uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/gm)).toHaveLength(actions.length)
		const scripts = upgrade.steps.flatMap(({ run }) => run ?? [])
		// A value reaches a script only through `env:`, and no dependency's script runs.
		for (const script of scripts) expect(script).not.toContain('${{')
		expect(scripts).toContain('bun install --frozen-lockfile --ignore-scripts')
		expect(scripts).toContain('bun packages/cli/src/index.ts platform upgrade --provider=gcp --yes')
		// What `init` writes to the Environment is what the workflow reads.
		expect([...new Set([...workflow.matchAll(/vars\.(\w+)/g)].map(([, name]) => name))].sort()).toEqual([
			'FABRIKA_GCP_BASE_IMAGE',
			'FABRIKA_GCP_DEPLOYER',
			'FABRIKA_GCP_IDENTITY_PROVIDER',
		])
	})

	test("the pin's check at run time is the one AWS's workflow makes", async () => {
		const check = (workflow: string): string | undefined => /grep -Eq '(\^v[^']+)'/.exec(workflow)?.[1]
		const pattern = check(await renderGcpSidecarWorkflow(VALUES))
		expect(pattern).toBeDefined()
		expect(pattern).toBe(check(await Bun.file(new URL('../../../provider-aws/src/installation/templates/platform.yml', import.meta.url)).text()))
	})

	test('the coordinates are the ones an upgrade reads', () => {
		expect(readGcpCoordinates(gcpCoordinatesFile(COORDINATES))).toEqual(COORDINATES)
	})

	test('a refresh rewrites its files and keeps the pin', async () => {
		await inTemp(async (dir) => {
			await materializeGcpSidecar(dir, VALUES)
			for (const file of GCP_SIDECAR_FILES) expect({ file, exists: await Bun.file(join(dir, file)).exists() }).toEqual({ file, exists: true })
			expect(await Bun.file(join(dir, 'README.md')).text()).toContain('**Add a required reviewer**')
			await materializeGcpSidecar(dir, { ...VALUES, fabrikaRef: 'v0.10.0', coordinates: { ...COORDINATES, cluster: 'other' } })
			expect(await readPinnedTag(dir)).toBe('v0.9.0')
			expect(readGcpCoordinates(await Bun.file(join(dir, 'coordinates.json')).text()).cluster).toBe('other')
		})
	})
})
