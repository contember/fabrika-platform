// Backlog 226: a deploy writes what its approved schema removes to IAM before anything publishes the new version, and
// the whole schema, widenings included, once the version is live. A narrowing IAM does not take fails the run with
// nothing published, so no version serves under rights IAM still grants.

import { ReconcileSchemaError } from '@fabrika/auth'
import type { AppSchema } from '@fabrika/auth-core'
import { IAM_FEATURES } from '@fabrika/iam-contract'
import { uuidv7 } from '@fabrika/platform'
import type { ControlProvider, ProviderDeployInput, ProviderNamespaceMember } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { LIVE_SESSION_SINCE } from '../approval/floors'
import type { ControlRepositories } from '../db'
import { narrowingOf } from '../iam-narrowing'
import type { IamSchemaPort } from '../iam-schema'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { frameworkLockfile, memoryCommits } from './helpers/commits'
import { BASE, edited } from './helpers/contracts'
import { createHarness } from './helpers/harness'
import { makeFakeLock } from './helpers/lock'
import { mapRunLogs } from './helpers/run-logs'
import { fixedProxySecrets } from './helpers/vault'

const OWNER_GRANTS = `owner: { grants: ['notes.read', 'notes.write', 'notes.delete']`
const EDITOR_GRANTS = `editor: { grants: ['notes.read', 'notes.write']`
/** The owner loses `notes.delete`: a narrowing only. */
const OWNER_NARROWED = edited(OWNER_GRANTS, `owner: { grants: ['notes.read', 'notes.write']`)
/** The editor gains `notes.delete`: a widening only. */
const EDITOR_WIDENED = edited(EDITOR_GRANTS, `editor: { grants: ['notes.read', 'notes.write', 'notes.delete']`)
/** A new action that an agent holds only by name, which no role gives. */
const ASKED_BY_NAME = edited(
	`'notes.delete': 'Delete notes' }`,
	`'notes.delete': 'Delete notes', 'notes.audit': { label: 'Audit notes', consent: 'explicit' } }`,
)
/** Both: the owner loses `notes.delete` while the editor gains it. */
const BOTH = edited(EDITOR_GRANTS, `editor: { grants: ['notes.read', 'notes.write', 'notes.delete']`, OWNER_NARROWED)

interface World {
	readonly db: ControlRepositories
	readonly deploys: ProviderDeployInput[]
	readonly republished: Array<readonly ProviderNamespaceMember[]>
	readonly logs: Map<string, string>
	contract: string
	/** The commit's files beside the contract. */
	readonly files: Record<string, string>
	/** What IAM holds for `notes@stage`, and every write it was asked for, with how many deploys had started then. */
	readonly iam: {
		held: AppSchema | null
		writes: Array<{ schema: AppSchema; needsConsent: boolean; beforePublish: boolean; deploysBefore: number; republishedBefore: number }>
	}
	/** What IAM answers the next write; it takes it otherwise. */
	refuse: Array<Error | null>
	/** What IAM says it does, or the error it answers instead; `asked` counts the deploys that asked. */
	features: readonly string[] | Error | null
	asked: number
	/** The membership transport keys the deploys asked for. */
	keysIssued: number
}

function world(): World {
	const { db } = createHarness()
	return {
		db,
		deploys: [],
		republished: [],
		logs: new Map(),
		contract: BASE,
		files: {},
		iam: { held: null, writes: [] },
		refuse: [],
		features: [],
		asked: 0,
		keysIssued: 0,
	}
}

function iam(w: World): IamSchemaPort {
	return {
		apply: (input) => {
			w.iam.writes.push({
				schema: input.schema,
				needsConsent: input.needsConsent === true,
				beforePublish: input.beforePublish === true,
				deploysBefore: w.deploys.length,
				republishedBefore: w.republished.length,
			})
			const refusal = w.refuse.shift() ?? null
			if (refusal !== null) return Promise.reject(refusal)
			w.iam.held = input.schema
			return Promise.resolve()
		},
	}
}

function provider(w: World): ControlProvider {
	return {
		id: 'harbor',
		normalizeRegistration: (input) => input,
		resolveSource: () => Promise.resolve({ commitSha: 'c'.repeat(40) }),
		deploy: (input) => {
			w.deploys.push(input)
			return Promise.resolve({ state: 'succeeded' })
		},
		namespaces: {
			normalize: (namespace) => namespace,
			namespaceResourceClaims: () => [],
			registrationResourceClaims: () => [],
			provision: (input) => Promise.resolve(input.namespace),
			reconcile: (input) => Promise.resolve(input.namespace),
			republish: (input) => {
				w.republished.push(input.members)
				return Promise.resolve({ namespace: input.namespace, settled: true })
			},
		},
	}
}

function deps(w: World): RunDeps {
	const logs = mapRunLogs(w.logs)
	return {
		repositories: w.db,
		provider: provider(w),
		proxySecrets: fixedProxySecrets,
		secrets: new VaultSecretResolver({}),
		lock: makeFakeLock(w.db),
		queue: { send: () => Promise.resolve() },
		logs,
		iamSchema: iam(w),
		...(w.features === null ? {} : {
			iamFeatures: {
				read: () => {
					w.asked += 1
					return w.features instanceof Error ? Promise.reject(w.features) : Promise.resolve(w.features ?? [])
				},
			},
		}),
		membershipTransport: {
			reconcile: (_app, _env, needed) => Promise.resolve(needed ? void (w.keysIssued += 1) : undefined).then(() => null),
			retire: () => Promise.resolve(),
			sweepOrphanedCopies: () => Promise.resolve(0),
		},
		workloadCredentials: {
			reconcile: () => Promise.resolve({ variables: {}, expiresAt: null, slots: [] }),
			retire: () => Promise.resolve(),
			renew: () => Promise.resolve([]),
			sweepOrphanedCopies: () => Promise.resolve(0),
			retryRevocations: () => Promise.resolve({ revoked: 0, failed: 0 }),
			confirm: () => Promise.resolve(),
		},
		commits: { ...memoryCommits(), open: (input) => memoryCommits({ ...w.files, 'fabrika.contract.ts': w.contract }).open(input) },
	}
}

async function seed(w: World): Promise<void> {
	await w.db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	await w.db.registry.createDeploymentNamespaceWithResourceClaims({
		id: 'apps-stage',
		env: 'stage',
		provider: 'harbor',
		exclusiveAppId: null,
		providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: {} }),
		state: 'ready',
	}, [])
	await w.db.registry.upsertAppEnv({
		appId: 'notes',
		env: 'stage',
		domain: 'stage.notes.example.test',
		namespaceId: 'apps-stage',
		provider: 'harbor',
		providerTargetJson: JSON.stringify({ provider: 'harbor', version: 1, payload: {} }),
		providerArtifactJson: JSON.stringify({ provider: 'harbor', version: 1, payload: {} }),
	})
}

async function deploy(w: World): Promise<{ runId: string; status: string; log: string }> {
	const runId = uuidv7()
	await w.db.runs.createRun({ id: runId, appId: 'notes', env: 'stage', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
	const { status } = await executeDeploy(deps(w), { runId })
	return { runId, status, log: w.logs.get(`runs/${runId}/control.ndjson`) ?? '' }
}

const grantsOf = (schema: AppSchema | null | undefined, role: string): readonly string[] | undefined => schema?.roles[role]?.permissions

/** The running version deployed from `BASE`: IAM holds its schema. */
async function running(w: World): Promise<AppSchema> {
	await seed(w)
	expect((await deploy(w)).status).toBe('succeeded')
	const held = w.iam.held
	if (held === null) throw new Error('the first deploy wrote no schema')
	expect(grantsOf(held, 'owner')).toContain('notes.delete')
	w.iam.writes.length = 0
	w.deploys.length = 0
	w.republished.length = 0
	return held
}

describe('a deploy of an endpoint only a live session reaches (ADR-0104)', () => {
	/** The `live-session` fixture at the first release that enforces the field, also `notes`: over `BASE` it takes roles and actions away too. */
	const fixture = new URL('../../../app/src/__tests__/fixtures/live-session/', import.meta.url)
	const live = async (w: World): Promise<void> => {
		for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(fixture))) w.files[path] = await Bun.file(new URL(path, fixture)).text()
		w.files['bun.lock'] = frameworkLockfile(LIVE_SESSION_SINCE.text)
		w.contract = w.files['fabrika.contract.ts'] ?? ''
	}

	test('an IAM whose tokens name no session, or that does not answer, stops it before anything is written or published', async () => {
		for (
			const [features, why] of [
				[[], "this installation's IAM does not name the session in its tokens yet, so the version is not published; upgrade the platform first"],
				[new Error('connect ECONNREFUSED'), 'IAM did not say whether it serves the contract'],
				[null, 'so the version is not published: this Control names no IAM'],
			] as const
		) {
			const w = world()
			const before = await running(w)
			const published = async () => (await w.db.registry.getAppEnv('notes', 'stage'))?.published_run_id
			const serving = await published()
			expect(serving).toBeString()
			expect(w.asked).toBe(0)
			await live(w)
			w.features = features

			const run = await deploy(w)

			expect(run.status).toBe('failed')
			expect(run.log).toContain(why)
			expect(run.log).toContain('endpoint api.mail.reveal declares')
			// The next table of the proxy is built from the published snapshot: it still is the one that runs.
			expect(await published()).toBe(serving ?? '')
			expect(w.keysIssued).toBe(0)
			expect(w.iam.writes).toEqual([])
			expect(w.republished).toEqual([])
			expect(w.deploys).toEqual([])
			expect(w.iam.held).toEqual(before)
		}
	})

	test('an upgraded IAM lets it out, and a contract without the field asks IAM nothing', async () => {
		const w = world()
		await running(w)
		await live(w)
		w.features = IAM_FEATURES
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.deploys).toHaveLength(1)
		expect(w.asked).toBe(1)
		expect(w.keysIssued).toBe(1)

		w.contract = BASE
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.asked).toBe(1)
	})
})

describe('a deploy that narrows access', () => {
	test('a narrowing IAM refuses fails the run before anything is published, and leaves IAM as it was', async () => {
		for (const refusal of [new ReconcileSchemaError('role owner is held by an external principal', 409), new Error('connect ECONNREFUSED')]) {
			const w = world()
			const before = await running(w)
			w.contract = OWNER_NARROWED
			w.refuse = [refusal]

			const run = await deploy(w)

			expect(run.status).toBe('failed')
			expect(w.iam.writes).toHaveLength(1)
			expect(grantsOf(w.iam.writes[0]?.schema, 'owner')).not.toContain('notes.delete')
			// No proxy table and no version: the old one keeps serving under the rights IAM still grants.
			expect(w.republished).toEqual([])
			expect(w.deploys).toEqual([])
			expect(w.iam.held).toEqual(before)
			expect(run.log).toContain(`IAM did not take the narrowing of the authz schema, so the version is not published: ${refusal.message}`)
		}
	})

	test('a widening IAM refuses fails the run after the publish, as before', async () => {
		const w = world()
		const before = await running(w)
		w.contract = EDITOR_WIDENED
		w.refuse = [new ReconcileSchemaError('IAM refuses', 400)]

		const run = await deploy(w)

		expect(run.status).toBe('failed')
		expect(w.iam.writes).toHaveLength(1)
		expect(w.iam.writes[0]).toMatchObject({ deploysBefore: 1, republishedBefore: 1 })
		expect(w.deploys).toHaveLength(1)
		expect(w.iam.held).toEqual(before)
		expect(run.log).toContain('reconcile-schema failed: IAM refuses')
	})

	test('a schema that narrows and widens writes the narrowing before the publish and the whole schema after it', async () => {
		const w = world()
		await running(w)
		w.contract = BOTH

		expect((await deploy(w)).status).toBe('succeeded')

		expect(w.iam.writes).toHaveLength(2)
		const [narrowing, whole] = w.iam.writes
		// IAM keeps the keys this deploy already issued for the version to come, and drops what the whole schema does not need.
		expect(narrowing).toMatchObject({ beforePublish: true, deploysBefore: 0, republishedBefore: 0 })
		expect(grantsOf(narrowing?.schema, 'owner')).toEqual(['notes.read', 'notes.write'])
		// The widening waits for the version that needs it.
		expect(grantsOf(narrowing?.schema, 'editor')).toEqual(['notes.read', 'notes.write'])
		expect(whole).toMatchObject({ beforePublish: false, deploysBefore: 1, republishedBefore: 1 })
		expect(grantsOf(whole?.schema, 'editor')).toContain('notes.delete')
		expect(w.iam.held).toEqual(w.deploys[0]?.environment.access?.schema ?? null)
	})

	test('before any deploy succeeded nothing is narrowed ahead, whatever schema IAM already holds', async () => {
		const held = world()
		const wider = await running(held)
		const w = world()
		await seed(w)
		w.iam.held = wider
		w.contract = OWNER_NARROWED

		expect((await deploy(w)).status).toBe('succeeded')

		// The running schema is read from the last succeeded run, so a wider one that reached IAM another way counts until
		// the version is live.
		expect(w.iam.writes).toHaveLength(1)
		expect(w.iam.writes[0]).toMatchObject({ deploysBefore: 1, republishedBefore: 1 })
		expect(grantsOf(w.iam.held, 'owner')).not.toContain('notes.delete')
	})

	test('an IAM that does not know actions an agent holds only by name stops the deploy before the publish', async () => {
		const w = world()
		const before = await running(w)
		w.contract = ASKED_BY_NAME
		w.refuse = [new ReconcileSchemaError('scopes: required', 400)]
		expect((await deploy(w)).status).toBe('failed')
		// What it was asked to take is what it holds, so nothing of the running version changed there.
		expect(w.iam.writes).toEqual([{ schema: before, needsConsent: true, beforePublish: true, deploysBefore: 0, republishedBefore: 0 }])
		expect(w.deploys).toEqual([])

		w.iam.writes.length = 0
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.iam.writes.map(({ needsConsent, deploysBefore }) => [needsConsent, deploysBefore])).toEqual([[true, 0], [false, 1]])
		expect(w.iam.held?.consentActions).toEqual([{ action: 'notes.audit', description: 'Audit notes' }])
		// The next version has nothing new to ask.
		w.iam.writes.length = 0
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.iam.writes).toHaveLength(1)
	})

	test('a version that adds a job keeps its key when only the running schema is written ahead', async () => {
		const jobs = (text: string): string =>
			edited(`\tapp: c.spa(`, `\tjobs: { nightly: c.cron('0 3 * * *', { actions: ['notes.read'] }) },\n\tapp: c.spa(`, text)
		// The question whether IAM knows the mark: nothing is narrowed, so no second write goes ahead.
		const w = world()
		const before = await running(w)
		w.contract = jobs(ASKED_BY_NAME)
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.iam.writes.map(({ beforePublish, deploysBefore }) => [beforePublish, deploysBefore])).toEqual([[true, 0], [false, 1]])
		// The write does not declare the job whose key is issued already: without the flag IAM would revoke it.
		expect(w.iam.writes[0]?.schema).toEqual(before)
		expect(before.workloads ?? []).toEqual([])
		expect(w.iam.held?.workloads).toEqual([{ kind: 'job', name: 'nightly', actions: ['notes.read'] }])
	})

	test('and when a grant that names an action the version gives back to grants is taken first', async () => {
		const fixture = new URL('../../../app/src/__tests__/fixtures/relation-only/', import.meta.url)
		const w = world()
		for await (const path of new Bun.Glob('**/*.ts').scan(fileURLToPath(fixture))) w.files[path] = await Bun.file(new URL(path, fixture)).text()
		w.contract = w.files['fabrika.contract.ts'] ?? ''
		const [contract, vocabulary] = [w.contract, w.files['src/vocabulary.ts'] ?? '']
		w.contract = edited('\tjobs: { sync },\n', '', contract)
		await seed(w)
		expect((await deploy(w)).status).toBe('succeeded')
		const before = w.iam.held
		if (before === null) throw new Error('the first deploy wrote no schema')
		expect(before.relationActions?.map(({ action }) => action)).toEqual(['mail.read', 'mail.write'])
		w.iam.writes.length = 0
		w.deploys.length = 0

		w.contract = contract
		w.files['src/vocabulary.ts'] = edited(`{ label: 'Read the own mailbox', held: 'relation' }`, `'Read the own mailbox'`, vocabulary)
		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.iam.writes.map(({ beforePublish, deploysBefore }) => [beforePublish, deploysBefore])).toEqual([[true, 0], [false, 1]])
		expect(w.iam.writes[0]?.schema).toEqual(before)
		expect(w.iam.held?.workloads?.map(({ name }) => name)).toEqual(['sync'])
	})

	test('a deploy that narrows nothing writes the schema once, after the publish', async () => {
		const w = world()
		await running(w)
		w.contract = EDITOR_WIDENED

		expect((await deploy(w)).status).toBe('succeeded')
		expect(w.iam.writes.map((write) => write.deploysBefore)).toEqual([1])
	})
})

describe('narrowingOf', () => {
	const base: AppSchema = {
		scopes: [{ type: 'workspace', creator: 'owner', members: { manage: 'notes.manage', list: 'notes.read' } }],
		actions: [{ action: 'notes.read' }, { action: 'notes.write' }, { action: 'notes.manage' }],
		roles: {
			owner: { name: 'owner', permissions: ['notes.read', 'notes.write', 'notes.manage'], member: { scope: 'workspace', assignableBy: ['owner'] } },
			reader: { name: 'reader', permissions: ['notes.read'] },
		},
		contract: true,
		workloads: [{ kind: 'job', name: 'digest', actions: ['notes.read', 'notes.write'] }],
	}

	test('takes away what the new schema removes and adds nothing it adds', () => {
		const after: AppSchema = {
			...base,
			actions: [{ action: 'notes.read' }, { action: 'notes.manage' }, { action: 'notes.export' }],
			roles: {
				owner: { name: 'owner', permissions: ['notes.read', 'notes.manage', 'notes.export'], member: { scope: 'workspace', assignableBy: ['owner'] } },
				auditor: { name: 'auditor', permissions: ['notes.export'] },
			},
			workloads: [{ kind: 'job', name: 'digest', actions: ['notes.read', 'notes.export'] }, { kind: 'webhook', name: 'in', actions: ['notes.read'] }],
		}

		const narrowing = narrowingOf(base, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema.actions).toEqual([{ action: 'notes.read' }, { action: 'notes.manage' }])
		expect(narrowing.schema.roles).toEqual({
			owner: { name: 'owner', permissions: ['notes.read', 'notes.manage'], member: { scope: 'workspace', assignableBy: ['owner'] } },
		})
		expect(narrowing.schema.workloads).toEqual([{ kind: 'job', name: 'digest', actions: ['notes.read'] }])
		expect(narrowing.schema.scopes).toEqual(base.scopes)
	})

	test('an action the new schema holds through a relation only stays one a grant may name until the publish', () => {
		const before: AppSchema = {
			...base,
			actions: [...base.actions, { action: 'mail.read' }],
			roles: {
				...base.roles,
				reader: { name: 'reader', permissions: ['notes.read', 'mail.read'] },
				colleague: { name: 'colleague', permissions: [], via: { owner: ['mail.read'] } },
			},
			workloads: [{ kind: 'job', name: 'digest', actions: ['notes.read', 'mail.read'] }],
		}
		const after: AppSchema = {
			...before,
			actions: base.actions,
			relationActions: [{ action: 'mail.archive' }, { action: 'mail.read' }],
			roles: {
				...base.roles,
				reader: { name: 'reader', permissions: ['notes.read'] },
				colleague: { name: 'colleague', permissions: [], via: { owner: ['mail.archive', 'mail.read'] } },
			},
		}

		const narrowing = narrowingOf(before, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		// IAM takes a relation-only action out of stored grants and custom policies for good, and the deploy may still fail.
		expect(narrowing.schema).toEqual({ ...before, roles: { ...before.roles, reader: { name: 'reader', permissions: ['notes.read'] } } })
		expect(narrowingOf({ ...before, roles: base.roles }, { ...after, roles: base.roles })).toEqual({ kind: 'none' })

		// Giving it back to grants widens, so nothing goes ahead.
		const { relationActions: _held, ...ordinary } = after
		expect(narrowingOf(after, { ...ordinary, actions: [...after.actions, { action: 'mail.archive' }, { action: 'mail.read' }] })).toEqual({
			kind: 'none',
		})
		// One the running version already holds so goes with the rest of what the new schema drops.
		const { relationActions: _dropped, ...without } = after
		const dropped = narrowingOf(after, { ...without, roles: base.roles, workloads: [{ kind: 'job', name: 'digest', actions: ['notes.read'] }] })
		if (dropped.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${dropped.kind}`)
		expect([dropped.schema.actions, dropped.schema.relationActions]).toEqual([base.actions, undefined])
	})

	test('an action an agent must name from now on is marked ahead, and one that need not be named any more keeps its mark', () => {
		const [first, ...others] = base.actions
		if (first === undefined) throw new Error('the base declares no action')
		const asking: AppSchema = { ...base, actions: others, consentActions: [first] }

		const narrowing = narrowingOf(base, asking)
		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema).toEqual(asking)
		expect(narrowingOf(asking, base)).toEqual({ kind: 'none' })
		expect(narrowingOf(asking, asking)).toEqual({ kind: 'none' })
	})

	test('an action both marks fall on is held as the running version holds it, and asked for by name already', () => {
		const relation = { action: 'mail.read' }
		const { relationActions: _none, ...plain } = base
		const roles = { ...base.roles, colleague: { name: 'colleague', permissions: [], via: { owner: ['mail.read'] } } }
		const before: AppSchema = { ...plain, roles, relationActions: [relation] }
		const after: AppSchema = { ...plain, roles, consentActions: [{ ...relation, held: 'relation' }] }

		const narrowing = narrowingOf(before, after)
		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema).toEqual(after)
	})

	test('a schema that only adds narrows nothing', () => {
		const after: AppSchema = {
			...base,
			actions: [...base.actions, { action: 'notes.export' }],
			roles: { ...base.roles, reader: { name: 'reader', permissions: ['notes.read', 'notes.export'] } },
		}
		expect(narrowingOf(base, after)).toEqual({ kind: 'none' })
	})

	test('a dimension that stops listing its members keeps the declaration, and a creator the new schema drops goes', () => {
		const after: AppSchema = {
			...base,
			scopes: [{ type: 'workspace' }],
			roles: { owner: base.roles.owner ?? { name: 'owner', permissions: [] } },
		}

		const narrowing = narrowingOf(base, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		// IAM deletes the membership transport key with the last dimension that lists members, which a later write does not
		// bring back; the creator, granted its role at a value's creation, goes.
		expect(narrowing.schema.scopes).toEqual([{ type: 'workspace', members: { manage: 'notes.manage', list: 'notes.read' } }])
		expect(Object.keys(narrowing.schema.roles)).toEqual(['owner'])
	})

	test('a changed creator and a removed workload keep the running values, so nothing is written ahead', () => {
		const after: AppSchema = {
			...base,
			scopes: [{ type: 'workspace', creator: 'reader', members: { manage: 'notes.manage', list: 'notes.read' } }],
			workloads: [],
		}
		// IAM revokes a removed workload's keys at once: a deploy failing after the ahead write would leave the running job without one.
		expect(narrowingOf(base, after)).toEqual({ kind: 'none' })
	})

	test('a link mount the new schema changes keeps its running definition and the actions it names', () => {
		const linked: AppSchema = {
			...base,
			actions: [...base.actions, { action: 'notes.share' }],
			links: { view: { dimension: 'workspace', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 30 } },
		}
		const after: AppSchema = {
			...linked,
			actions: [{ action: 'notes.read' }, { action: 'notes.write' }, { action: 'notes.manage' }, { action: 'notes.link' }],
			roles: { ...base.roles, reader: { name: 'reader', permissions: [] } },
			links: { view: { dimension: 'workspace', grants: ['notes.write'], issuedBy: 'notes.link', maxDays: 7 } },
		}

		const narrowing = narrowingOf(linked, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		// IAM revokes every link of a mount it no longer holds; the shorter lifetime applies to links issued from now on.
		expect(narrowing.schema.links).toEqual({ view: { dimension: 'workspace', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 7 } })
		expect(narrowing.schema.actions.map((action) => action.action)).toContain('notes.share')
		expect(narrowing.schema.roles.reader?.permissions).toEqual([])
	})

	test("a public procedure whose action is renamed keeps its own, and a role's narrowing still goes ahead", () => {
		// IAM refuses a role that grants a public procedure's action, so the procedure holds one no role does.
		const procedure: AppSchema = {
			...base,
			actions: [...base.actions, { action: 'notes.send' }],
			workloads: [{ kind: 'public', name: 'api.submit', actions: ['notes.send'] }],
		}
		const after: AppSchema = {
			...procedure,
			actions: [...base.actions, { action: 'notes.submit' }],
			roles: { ...base.roles, owner: { name: 'owner', permissions: ['notes.read'], member: { scope: 'workspace', assignableBy: ['owner'] } } },
			workloads: [{ kind: 'public', name: 'api.submit', actions: ['notes.submit'] }],
		}

		const narrowing = narrowingOf(procedure, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema.workloads).toEqual(procedure.workloads)
		expect(narrowing.schema.actions.map((action) => action.action)).toEqual(['notes.read', 'notes.write', 'notes.manage', 'notes.send'])
		expect(narrowing.schema.roles.owner?.permissions).toEqual(['notes.read'])
	})

	test('a kept delegation that creates values keeps its creator, and the creator role, holding nothing', () => {
		const creating: AppSchema = { ...base, delegations: { 'api.create': { action: 'notes.write', dimension: 'workspace', purpose: 'creates' } } }
		const after: AppSchema = {
			...base,
			scopes: [{ type: 'workspace', members: { manage: 'notes.manage', list: 'notes.read' } }],
			roles: { reader: { name: 'reader', permissions: [] } },
		}

		const narrowing = narrowingOf(creating, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema.scopes[0]?.creator).toBe('owner')
		expect(narrowing.schema.roles.owner).toEqual({ name: 'owner', permissions: [], member: { scope: 'workspace', assignableBy: [] } })
		expect(narrowing.schema.roles.reader?.permissions).toEqual([])
	})

	test("a job that issues a kept mount's links keeps the mount's actions while a role narrows", () => {
		const issuing: AppSchema = {
			...base,
			actions: [...base.actions, { action: 'notes.share' }],
			links: { view: { dimension: 'workspace', grants: ['notes.read'], issuedBy: 'notes.share', maxDays: 30 } },
			workloads: [{ kind: 'job', name: 'sharer', actions: ['notes.read', 'notes.share'], issues: 'view' }],
		}
		const after: AppSchema = {
			...issuing,
			actions: [...base.actions, { action: 'notes.link' }],
			roles: { ...base.roles, reader: { name: 'reader', permissions: [] } },
			links: { view: { dimension: 'workspace', grants: ['notes.read'], issuedBy: 'notes.link', maxDays: 30 } },
			workloads: [{ kind: 'job', name: 'sharer', actions: ['notes.read', 'notes.link'], issues: 'view' }],
		}

		const narrowing = narrowingOf(issuing, after)

		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema.workloads).toEqual(issuing.workloads)
		expect(narrowing.schema.roles.reader?.permissions).toEqual([])
	})

	test("who reads who lost access stays as it runs until the whole schema: IAM would refuse the running version's question", () => {
		const jobs = (...declaring: readonly string[]): AppSchema => ({
			...base,
			workloads: ['offboard', 'cleanup'].map((name) => ({
				kind: 'job',
				name,
				actions: ['notes.read'],
				...(declaring.includes(name) ? { memberChanges: true as const } : {}),
			})),
		})
		const reading = jobs('offboard')
		expect(narrowingOf(reading, jobs())).toEqual({ kind: 'none' })
		expect(narrowingOf(reading, jobs('cleanup'))).toEqual({ kind: 'none' })
		expect(narrowingOf(reading, { ...base, workloads: [] })).toEqual({ kind: 'none' })
		expect(narrowingOf(jobs(), reading)).toEqual({ kind: 'none' })
		// A role that narrows beside it still goes ahead, and the declaration with it as it was.
		const narrowing = narrowingOf(reading, { ...jobs('cleanup'), roles: {} })
		if (narrowing.kind !== 'narrowing') throw new Error(`expected a narrowing, got ${narrowing.kind}`)
		expect(narrowing.schema.workloads).toEqual(reading.workloads)
	})

	test('an unchanged schema narrows nothing, an empty assigner list included', () => {
		const roles = { ...base.roles, owner: { name: 'owner', permissions: ['notes.read'], member: { scope: 'workspace', assignableBy: [] } } }
		expect(narrowingOf({ ...base, roles }, { ...base, roles })).toEqual({ kind: 'none' })
	})
})
