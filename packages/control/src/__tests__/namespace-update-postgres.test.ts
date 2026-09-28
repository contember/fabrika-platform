// The namespace update's guarded writes against a REAL Postgres (backlog 79).
//
// The claim, the success write and the restore are compare-and-set UPDATEs whose guard compares a
// nullable `last_error` through `COALESCE`, and the lease is an upsert with a conditional `DO UPDATE` —
// both shapes that can behave differently on the two dialects. `namespace-update.test.ts` proves the
// behaviour on SQLite/D1.
//
// Skips cleanly (with a reason) when FABRIKA_TEST_POSTGRES_URL is unset — see helpers/postgres.ts.

import type { AuthContext } from '@fabrika/auth'
import {
	type ControlProvider,
	PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED,
	type ProviderEnvelope,
	ProviderNamespaceError,
	type ProviderNamespaceUpdates,
} from '@fabrika/provider-contract'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { encodeNamespaceError, namespaceLockKey, type NamespaceUseCaseContext, updateNamespaceUseCase } from '../api/namespaces'
import { type ControlRepositories, createControlRepositories, type DeploymentNamespaceRow } from '../db'
import { createPostgres, hasPostgres, type PostgresFixture, skipReason } from './helpers/postgres'

if (!hasPostgres) {
	console.warn(`namespace-update-postgres.test.ts ${skipReason}`)
}

let fixture: PostgresFixture | null = null
let db: ControlRepositories

beforeAll(async () => {
	if (!hasPostgres) return
	fixture = await createPostgres('vozka_ns_update')
	db = createControlRepositories(fixture.db)
})

afterAll(async () => {
	await fixture?.close()
})

const target = (phase: string): ProviderEnvelope => ({ provider: 'harbor', version: 1, payload: { phase } })
const UNCONFIRMED = encodeNamespaceError(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED, 'retry namespaces.update with the same target')

async function seed(id: string, state: 'ready' | 'failed', lastError: string | null = null): Promise<DeploymentNamespaceRow> {
	await db.registry.createDeploymentNamespace({
		id,
		env: 'prod',
		provider: 'harbor',
		exclusiveAppId: null,
		providerTargetJson: JSON.stringify(target('small')),
		state,
	})
	const row = lastError === null
		? await db.registry.getDeploymentNamespace(id)
		: await db.registry.updateDeploymentNamespace({ id, providerTargetJson: JSON.stringify(target('small')), state, lastError })
	if (row === null) throw new Error(`seeding ${id} failed`)
	return row
}

const snapshot = (row: DeploymentNamespaceRow) => ({ state: row.state, providerTargetJson: row.provider_target_json, lastError: row.last_error })

describe.skipIf(!hasPostgres)('namespace update writes on Postgres', () => {
	test('a claim from ready lands once, and a second claim from the same row does not', async () => {
		const ready = await seed('claim-prod', 'ready')
		const claim: ReturnType<typeof snapshot> = { state: 'failed', providerTargetJson: ready.provider_target_json, lastError: UNCONFIRMED }

		const first = await db.registry.transitionDeploymentNamespace({ id: ready.id, from: snapshot(ready), to: claim })
		const second = await db.registry.transitionDeploymentNamespace({ id: ready.id, from: snapshot(ready), to: claim })

		expect(first).toMatchObject({ state: 'failed', last_error: UNCONFIRMED })
		expect(second).toBeNull()
	})

	test('a requeue or removal that read the row before the claim cannot touch the marked row', async () => {
		const ready = await seed('guarded-prod', 'ready')
		const claimed = await db.registry.transitionDeploymentNamespace({
			id: ready.id,
			from: snapshot(ready),
			to: { state: 'failed', providerTargetJson: ready.provider_target_json, lastError: UNCONFIRMED },
		})
		if (claimed === null) throw new Error('claim failed')

		expect(await db.registry.requeueDeploymentNamespace(ready.id)).toBeNull()
		expect(await db.registry.deleteDeploymentNamespaceWithResourceClaims(ready.id)).toBeNull()
		expect(await db.registry.getDeploymentNamespace(ready.id)).toEqual(claimed)

		const stored = await db.registry.transitionDeploymentNamespace({
			id: ready.id,
			from: snapshot(claimed),
			to: { state: 'ready', providerTargetJson: JSON.stringify(target('large')), lastError: null },
		})
		expect(stored?.state).toBe('ready')
		// Once the marker is gone the ordinary guards apply again.
		expect((await db.registry.requeueDeploymentNamespace(ready.id))?.state).toBe('pending')
	})

	test('the success write returns a claimed row to ready with the new target and no error', async () => {
		const ready = await seed('success-prod', 'ready')
		const claimed = await db.registry.transitionDeploymentNamespace({
			id: ready.id,
			from: snapshot(ready),
			to: { state: 'failed', providerTargetJson: ready.provider_target_json, lastError: UNCONFIRMED },
		})
		if (claimed === null) throw new Error('claim failed')

		const stored = await db.registry.transitionDeploymentNamespace({
			id: ready.id,
			from: snapshot(claimed),
			to: { state: 'ready', providerTargetJson: JSON.stringify(target('large')), lastError: null },
		})

		expect(stored).toMatchObject({ state: 'ready', last_error: null })
		expect(JSON.parse(stored?.provider_target_json ?? 'null')).toEqual(target('large'))
		// A write guarded on the CLAIMED row no longer matches once it moved on.
		expect(await db.registry.transitionDeploymentNamespace({ id: ready.id, from: snapshot(claimed), to: snapshot(claimed) })).toBeNull()
	})

	test('a definite-failure restore puts back the exact row, NULL error included', async () => {
		const ready = await seed('restore-prod', 'ready')
		const claimed = await db.registry.transitionDeploymentNamespace({
			id: ready.id,
			from: snapshot(ready),
			to: { state: 'failed', providerTargetJson: ready.provider_target_json, lastError: UNCONFIRMED },
		})
		if (claimed === null) throw new Error('claim failed')

		const restored = await db.registry.transitionDeploymentNamespace({ id: ready.id, from: snapshot(claimed), to: snapshot(ready) })

		expect(restored).toEqual(ready)
	})

	test('the namespace lease is exclusive until released', async () => {
		const key = namespaceLockKey('lease-prod')

		expect(await db.registry.acquireNamespaceLease(key, 'first', 60_000)).toBe(true)
		expect(await db.registry.acquireNamespaceLease(key, 'second', 60_000)).toBe(false)
		await db.registry.releaseNamespaceLease(key, 'second')
		expect(await db.registry.acquireNamespaceLease(key, 'second', 60_000)).toBe(false)
		await db.registry.releaseNamespaceLease(key, 'first')
		expect(await db.registry.acquireNamespaceLease(key, 'second', 60_000)).toBe(true)
		await db.registry.releaseNamespaceLease(key, 'second')
	})
})

describe.skipIf(!hasPostgres)('namespaces.update use case on Postgres', () => {
	function context(apply: ProviderNamespaceUpdates['apply']): NamespaceUseCaseContext {
		const provider: ControlProvider = {
			id: 'harbor',
			normalizeRegistration: (input) => input,
			deploy: () => Promise.resolve({ state: 'succeeded' }),
			namespaces: {
				normalize: (namespace) => namespace,
				namespaceResourceClaims: () => [],
				registrationResourceClaims: () => [],
				provision: (input) => Promise.resolve(input.namespace),
				reconcile: (input) => Promise.resolve(input.namespace),
				updates: {
					plan: (namespace, requested) => ({ namespace: { ...namespace, target: requested }, change: { field: 'phase', from: 'small', to: 'large' } }),
					apply,
				},
			},
		}
		const auth: AuthContext = {
			ok: true,
			principal: { id: 'operator', type: 'user', label: 'operator@test' },
			can: () => true,
			scopedTo: () => null,
			audit: () => Promise.resolve(),
		}
		return { repositories: db, provider, auth, signal: new AbortController().signal, queue: { send: () => Promise.resolve() } }
	}

	const status = async (promise: Promise<unknown>): Promise<number | null> => {
		const outcome = await promise.then(() => null, (cause: unknown) => cause)
		if (outcome === null) return null
		const httpStatus = typeof outcome === 'object' ? Reflect.get(outcome, 'httpStatus') : undefined
		if (typeof httpStatus !== 'number') throw outcome
		return httpStatus
	}

	test('a second update during an in-flight one is refused, and the first lands ready', async () => {
		await seed('inflight-prod', 'ready')
		let release = (): void => {}
		const held = new Promise<void>((resolve) => {
			release = resolve
		})
		let started = false
		const c = context(async (input) => {
			started = true
			await held
			return input.next
		})

		const first = updateNamespaceUseCase(c, 'inflight-prod', { target: target('large') })
		while (!started) await Bun.sleep(1)
		expect((await db.registry.getDeploymentNamespace('inflight-prod'))?.last_error).toContain(PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED)
		expect(await status(updateNamespaceUseCase(c, 'inflight-prod', { target: target('large') }))).toBe(409)
		release()

		expect((await first).state).toBe('ready')
		const row = await db.registry.getDeploymentNamespace('inflight-prod')
		expect(row?.last_error).toBeNull()
		expect(JSON.parse(row?.provider_target_json ?? 'null')).toEqual(target('large'))
	})

	test('a definite provider failure restores the row as it was', async () => {
		const before = await seed('definite-prod', 'ready')

		expect(await status(updateNamespaceUseCase(context(() => Promise.reject(new Error('refused'))), 'definite-prod', { target: target('large') })))
			.toBe(502)

		expect(await db.registry.getDeploymentNamespace('definite-prod')).toEqual(before)
	})

	test('an unconfirmed outcome keeps the marker, and a retry from it converges to ready', async () => {
		await seed('unconfirmed-prod', 'ready')
		const unconfirmed = context(() => Promise.reject(new ProviderNamespaceError('not confirmed', PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED, true)))

		expect(await status(updateNamespaceUseCase(unconfirmed, 'unconfirmed-prod', { target: target('large') }))).toBe(502)
		const marked = await db.registry.getDeploymentNamespace('unconfirmed-prod')
		expect(marked?.state).toBe('failed')
		expect(marked?.last_error).toContain(`${PROVIDER_NAMESPACE_UPDATE_UNCONFIRMED}: retry namespaces.update with the same target`)
		expect(JSON.parse(marked?.provider_target_json ?? 'null')).toEqual(target('small'))

		const retried = await updateNamespaceUseCase(context(async (input) => input.next), 'unconfirmed-prod', { target: target('large') })

		expect(retried.state).toBe('ready')
		expect(retried.lastError).toBeNull()
	})

	test('update is refused from any other failure', async () => {
		await seed('other-failure-prod', 'failed', encodeNamespaceError('insufficientPermissions', 'denied'))

		expect(await status(updateNamespaceUseCase(context(async (input) => input.next), 'other-failure-prod', { target: target('large') }))).toBe(409)
	})
})
