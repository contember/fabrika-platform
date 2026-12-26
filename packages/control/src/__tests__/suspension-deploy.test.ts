// A deploy of an environment that the provider's switch took offline (`ProviderSuspension`, on Cloudflare one on
// Postgres through Hyperdrive) hands `FABRIKA_SUSPENDED`, so the version it deploys stays offline; every other deploy
// hands `null`, which removes it.

import { FABRIKA_SUSPENDED, SUSPENDED_VALUE } from '@fabrika/auth-core'
import { uuidv7 } from '@fabrika/platform'
import type { ControlProvider, ProviderDeployInput } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { executeDeploy, type RunDeps } from '../run-lifecycle'
import { VaultSecretResolver } from '../secret-resolver'
import { memoryCommits } from './helpers/commits'
import { createHarness } from './helpers/harness'
import { kitFiles, NOTES_MIGRATION } from './helpers/kit-contract'
import { fixtureProtect, makeFakeLock } from './helpers/lock'
import { noRunLogs } from './helpers/run-logs'
import { FakeSwitch } from './helpers/suspension-switch'

const COMMIT = 'c'.repeat(40)
const ENVELOPE = JSON.stringify({ provider: 'harbor', version: 1, payload: {} })

async function handed(
	options: { readonly suspended: boolean; readonly covered: boolean },
): Promise<{ value: string | null; credential: boolean } | undefined> {
	const { db } = createHarness()
	await db.registry.createApp({ id: 'notes', repoUrl: 'github.com/acme/notes' })
	await db.registry.upsertAppEnv({
		appId: 'notes',
		env: 'prod',
		domain: 'notes.acme.cz',
		namespaceId: null,
		provider: 'harbor',
		providerTargetJson: ENVELOPE,
		providerArtifactJson: ENVELOPE,
	})
	// Unprotected, so the contract publishes without an approval (ADR-0050).
	await fixtureProtect(db.registry, makeFakeLock(db), { appId: 'notes', env: 'prod' }, false)
	if (options.suspended) expect(await db.registry.setAppEnvSuspension('notes', 'prod', { at: 100, fromMode: null }, null)).not.toBeNull()
	const toggle = new FakeSwitch()
	const inputs: ProviderDeployInput[] = []
	const provider: ControlProvider = {
		id: 'harbor',
		normalizeRegistration: (input) => input,
		applicationRoot: () => '',
		resolveSource: () => Promise.resolve({ commitSha: COMMIT }),
		deploy: (input) => {
			inputs.push(input)
			return Promise.resolve({ state: 'succeeded' })
		},
		// The kit's contract reads as SQLite; the switch covers it here so the deploy's own rule is what is tested.
		suspension: { ...toggle.suspension, covers: () => options.covered },
	}
	const deps: RunDeps = {
		repositories: db,
		provider,
		secrets: new VaultSecretResolver({}),
		lock: makeFakeLock(db),
		queue: { send: () => Promise.resolve() },
		logs: noRunLogs,
		commits: {
			...memoryCommits(),
			open: (input) => memoryCommits({ ...kitFiles(), [`db/migrations/${NOTES_MIGRATION.name}`]: NOTES_MIGRATION.sql }).open(input),
		},
		controlOrigin: 'https://control.acme.cz',
		iamIssuer: 'https://iam.acme.cz',
	}
	const runId = uuidv7()
	await db.runs.createRun({ id: runId, appId: 'notes', env: 'prod', ref: 'refs/heads/main', trigger: 'manual', actor: 'user:test' })
	expect((await executeDeploy(deps, { runId })).status).toBe('succeeded')
	// A deploy never sets the switch itself: only `suspend` and `resume` do.
	expect(toggle.sets).toEqual([])
	return inputs[0]?.managedEnvironment[FABRIKA_SUSPENDED]
}

describe('the switch a deploy hands', () => {
	test('a suspended environment the switch covers gets it, as a value that is no credential', async () => {
		expect(await handed({ suspended: true, covered: true })).toEqual({ value: SUSPENDED_VALUE, credential: false })
	})

	test('a serving environment gets null, which removes it', async () => {
		expect(await handed({ suspended: false, covered: true })).toEqual({ value: null, credential: false })
	})

	test("an environment the switch does not cover gets null: its suspension is its object's or its proxy's", async () => {
		expect(await handed({ suspended: true, covered: false })).toEqual({ value: null, credential: false })
	})
})
