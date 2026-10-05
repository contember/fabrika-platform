import { SqlDeployLocks } from '@fabrika/platform'
import { expect, test } from 'bun:test'
import { NamespaceEffectRepository } from '../db/namespace-effects'
import { createHarness } from './helpers/harness'

async function fixture() {
	const harness = createHarness()
	let now = 1000
	const locks = new SqlDeployLocks(harness.d1, { now: () => now })
	const effects = new NamespaceEffectRepository(harness.d1, () => now)
	for (const id of ['first', 'alias']) {
		await harness.db.registry.createDeploymentNamespace({
			id,
			env: 'prod',
			provider: 'zerops',
			exclusiveAppId: null,
			providerTargetJson: '{}',
			state: 'ready',
		})
	}
	const invocation = { namespaceId: 'first', holder: 'original' }
	expect(await locks.acquire('namespace:first', invocation.holder, 100)).toBe(true)
	return {
		...harness,
		effects,
		locks,
		invocation,
		expire: () => {
			now += 101
		},
	}
}

test('expired ownership retains the old operation and only permits its recovery', async () => {
	const f = await fixture()
	try {
		await f.effects.begin({ invocation: f.invocation, writer: 'ordinary', operationId: 'old', resources: [] })
		f.expire()
		await expect(f.effects.finish(f.invocation, 'old')).rejects.toThrow()
		const replacement = { namespaceId: 'first', holder: 'replacement' }
		expect(await f.locks.acquire('namespace:first', replacement.holder, 100)).toBe(true)
		await expect(f.effects.begin({ invocation: replacement, writer: 'ordinary', operationId: 'new', resources: [] })).rejects.toThrow()
		expect(await f.effects.begin({ invocation: replacement, writer: 'ordinary', operationId: 'new', resources: [], resume: true })).toBe('old')
		await expect(f.effects.enroll(replacement, '{}', [])).rejects.toThrow()
		expect((await f.effects.read('first'))?.writer).toBe('ordinary')
		await f.effects.finish(replacement, 'old')
		await f.effects.enroll(replacement, '{}', [])
		await expect(f.effects.begin({ invocation: replacement, writer: 'ordinary', operationId: 'new', resources: [] })).rejects.toThrow()
	} finally {
		f.sqlite.close()
	}
})

test('physical resource aliases cannot acquire a second writer, and collisions roll back admission', async () => {
	const f = await fixture()
	try {
		const resources = [{ provider: 'zerops', kind: 'project', id: 'physical-project' }]
		await f.effects.begin({ invocation: f.invocation, writer: 'ordinary', operationId: 'first-operation', resources })
		await f.effects.finish(f.invocation, 'first-operation')
		const alias = { namespaceId: 'alias', holder: 'alias-holder' }
		expect(await f.locks.acquire('namespace:alias', alias.holder, 100)).toBe(true)
		await expect(f.effects.begin({ invocation: alias, writer: 'ordinary', operationId: 'alias-operation', resources })).rejects.toThrow()
		expect(await f.effects.read('alias')).toBeNull()
		expect(await f.db.registry.deleteDeploymentNamespaceWithResourceClaims('first')).toBeNull()
	} finally {
		f.sqlite.close()
	}
})
