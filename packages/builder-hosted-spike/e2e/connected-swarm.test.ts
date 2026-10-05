import { createSwarmVmExecutionProvider, SwarmClient, swarmVmExecutionMigrationPlan } from '@fabrika/provider-execution-swarmvm'
import { expect, test } from 'bun:test'
import { checkInput, executionAccess, executionAttempt } from '../../provider-execution-swarmvm/broker/fixtures'
import { brokerReceiptSchema, recipeSchema } from '../../provider-execution-swarmvm/src/broker-protocol'
import { CHECK_RECIPE, RECIPE_DIGEST } from '../src/persistence/contracts'
import { sqliteHarness } from '../src/persistence/test-harness'
import { ConnectedSwarmApi } from './connected-swarm'

test('external Swarm executes exact uploaded CHECK through the actual broker, proves closure, and retains lost execution custody', async () => {
	const api = await ConnectedSwarmApi.create({
		recipe: recipeSchema.parse(CHECK_RECIPE),
		recipeDigest: RECIPE_DIGEST,
		imageId: 'sha256:c7b233855e038081984786c223bdcd7aa08ed8f974b40f8a9a444b4546e47756',
		bunVersion: '1.3.14',
	})
	const sql = sqliteHarness()
	try {
		for (const bundle of swarmVmExecutionMigrationPlan().bundles) for (const migration of bundle.migrations) sql.sqlite.exec(migration.sql)
		const compose = () =>
			createSwarmVmExecutionProvider({
				database: sql.db,
				config: api.configuration,
				client: new SwarmClient({ baseOrigin: api.configuration.apiOrigin, apiToken: api.configuration.apiToken, fetch: api.fetch }),
			})
		let provider = await compose()
		const target = provider.encodeTarget({ poolBindingReference: api.configuration.poolBindingReference })
		const prepare = () => provider.runtime.prepare({ attempt: { ...executionAttempt(), installationId: api.configuration.installationId }, target })
		const input = { ...checkInput(), recipe: api.configuration.recipe, recipeDigest: RECIPE_DIGEST }
		input.files[2] = {
			path: 'src/app.test.ts',
			content: `import { test, expect } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { answer } from './app'
test('actual uploaded source and isolated execution', async () => {
  expect(answer).toBe(42)
  expect(process.getuid()).toBe(2023)
  expect(process.getgid()).toBe(2023)
  for (const path of ['/var/run/docker.sock', '/etc/fabrika/swarmvm-broker.json', '/work', '/repository', '/repo']) expect(existsSync(path)).toBe(false)
  expect(Object.keys(process.env).some(key => /TOKEN|SECRET|PASSWORD|AWS|S3|DATABASE|FABRIKA|IAM/.test(key))).toBe(false)
  expect(readFileSync('/proc/self/status', 'utf8')).toMatch(/NoNewPrivs:\\s+1/)
  expect(readFileSync('/proc/self/status', 'utf8')).toMatch(/CapEff:\\s+0000000000000000/)
  await expect(fetch('http://1.1.1.1', { signal: AbortSignal.timeout(100) })).rejects.toThrow()
})`,
		}
		const handle = await prepare()
		try {
			await provider.runtime.dispatch(handle, input, executionAccess())
		} catch (error) {
			console.error({ receipts: api.receipts, calls: api.calls, failures: api.failures })
			throw error
		}
		expect((await provider.runtime.inspect(handle, executionAccess().signal)).state).toBe('succeeded')
		const artifact = await provider.runtime.readArtifact(handle, executionAccess().signal)
		expect(new TextDecoder().decode(artifact)).toContain('42')
		expect(new TextDecoder().decode(artifact)).not.toContain('checked')
		const receipts = api.receipts.map(receipt => brokerReceiptSchema.parse(receipt))
		const completed = receipts.find(receipt => receipt.action === 'run')
		expect(completed).toMatchObject({ state: 'completed', workloadClosed: true, uid: 2023, exitCode: 0, brokerSha256: api.configuration.brokerSha256 })
		expect(await provider.runtime.stop(handle, executionAccess())).toBe('confirmed')
		provider = await compose()
		expect((await provider.runtime.inspect(handle, executionAccess().signal)).state).toBe('stopped')
		expect(await provider.runtime.readArtifact(handle, executionAccess().signal)).toEqual(artifact)
		const failedInput = { ...checkInput(), recipe: api.configuration.recipe, recipeDigest: RECIPE_DIGEST }
		failedInput.files[2] = {
			path: 'src/app.test.ts',
			content: "import {test, expect} from 'bun:test'; test('real failure', () => expect(false).toBe(true))",
		}
		const failed = await prepare()
		await provider.runtime.dispatch(failed, failedInput, executionAccess())
		expect((await provider.runtime.inspect(failed, executionAccess().signal)).state).toBe('failed')
		await expect(provider.runtime.readArtifact(failed, executionAccess().signal)).rejects.toThrow()
		expect(await provider.runtime.stop(failed, executionAccess())).toBe('confirmed')
		const unknown = await prepare()
		api.loseNextRunResponse = true
		await expect(provider.runtime.dispatch(unknown, input, executionAccess())).rejects.toThrow()
		const sent = api.calls.filter(call => call.action === 'run').length
		provider = await compose()
		expect((await provider.runtime.inspect(unknown, executionAccess().signal)).state).toBe('unknown')
		await provider.runtime.dispatch(unknown, input, executionAccess())
		expect(api.calls.filter(call => call.action === 'run')).toHaveLength(sent)
		expect(await provider.runtime.stop(unknown, executionAccess())).toBe('unknown')
	} finally {
		await api.close()
		sql.sqlite.close()
	}
}, 120_000)
