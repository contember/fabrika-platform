import { describe, expect, test } from 'bun:test'
import { assertRunnerInstance, assertRunnerPlace, runnerInstanceId, type RunnerInstanceIds, runnerInstanceName } from '../runner-key'

// Any Worker on the account can bind `RunnerContainer` and address an instance by name. A name keyed with
// FABRIKA_RUNNER_KEY is what keeps it away from a real run's container (backlog 89).

const RUN_ID = '0198c0de-0000-7000-8000-000000000001'
const OTHER_RUN_ID = '0198c0de-0000-7000-8000-000000000002'

const id = (name: string, jurisdiction?: string): DurableObjectId => ({
	name,
	...(jurisdiction === undefined ? {} : { jurisdiction }),
	toString: () => name,
	equals: (other) => other.name === name && other.jurisdiction === jurisdiction,
})
const namespace: RunnerInstanceIds = {
	idFromName: (name) => id(name),
	jurisdiction: (jurisdiction) => ({ idFromName: (name) => id(name, jurisdiction) }),
}

describe('runnerInstanceName', () => {
	test('is never the run id, differs per key and per run, and is stable for the same pair', async () => {
		const name = await runnerInstanceName('key-a', RUN_ID)
		expect(name).toMatch(/^[0-9a-f]{64}$/)
		expect(name).not.toContain(RUN_ID)
		expect(name).not.toContain('key-a')
		expect(await runnerInstanceName('key-a', RUN_ID)).toBe(name)
		expect(await runnerInstanceName('key-b', RUN_ID)).not.toBe(name)
		expect(await runnerInstanceName('key-a', OTHER_RUN_ID)).not.toBe(name)
	})

	test('an unset key addresses nothing', async () => {
		await expect(runnerInstanceName(undefined, RUN_ID)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
		await expect(runnerInstanceName('', RUN_ID)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
	})
})

describe('assertRunnerInstance', () => {
	test("the run's own keyed instance may act for it", async () => {
		const self = id(await runnerInstanceName('key-a', RUN_ID))
		await expect(assertRunnerInstance(namespace, self, 'key-a', RUN_ID)).resolves.toBeUndefined()
	})

	test('an instance named by the run id, by guess, under another key or for another run cannot', async () => {
		const foreign = [
			id(RUN_ID),
			id('attacker-chosen'),
			id(await runnerInstanceName('key-b', RUN_ID)),
			id(await runnerInstanceName('key-a', OTHER_RUN_ID)),
		]
		for (const self of foreign) {
			await expect(assertRunnerInstance(namespace, self, 'key-a', RUN_ID)).rejects.toThrow('runner: this instance does not belong to that run')
		}
	})

	test('an unset key refuses every instance', async () => {
		await expect(assertRunnerInstance(namespace, id(RUN_ID), undefined, RUN_ID)).rejects.toThrow('FABRIKA_RUNNER_KEY is not configured')
	})
})

describe('the data jurisdiction', () => {
	test("a run's instance is opened in the installation's, and in none without one", async () => {
		expect((await runnerInstanceId(namespace, 'key-a', RUN_ID, 'eu')).jurisdiction).toBe('eu')
		expect((await runnerInstanceId(namespace, 'key-a', RUN_ID, undefined)).jurisdiction).toBeUndefined()
		expect((await runnerInstanceId(namespace, 'key-a', RUN_ID, 'none')).jurisdiction).toBeUndefined()
		await expect(runnerInstanceId(namespace, 'key-a', RUN_ID, 'mars')).rejects.toThrow('a jurisdiction this release does not know')
	})

	test('no job starts in an instance that lies elsewhere', () => {
		expect(() => assertRunnerPlace(id('a', 'eu'), 'eu')).not.toThrow()
		expect(() => assertRunnerPlace(id('a'), undefined)).not.toThrow()
		expect(() => assertRunnerPlace(id('a'), 'eu')).toThrow('in the jurisdiction none, not eu')
		expect(() => assertRunnerPlace(id('a', 'eu'), undefined)).toThrow('in the jurisdiction eu, not none')
		expect(() => assertRunnerPlace(id('a'), 'none')).not.toThrow()
		expect(() => assertRunnerPlace(id('a', 'eu'), 'none')).toThrow('in the jurisdiction eu, not none')
	})

	test('a run in flight while the setting changes still settles in its own instance', async () => {
		const name = await runnerInstanceName('key-a', RUN_ID)
		for (const self of [id(name), id(name, 'eu')]) await expect(assertRunnerInstance(namespace, self, 'key-a', RUN_ID)).resolves.toBeUndefined()
	})
})
