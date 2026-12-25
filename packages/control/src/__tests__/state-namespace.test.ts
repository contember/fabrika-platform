// A Cloudflare environment may name the KV namespace that keeps its deploy state. One application's state is no other
// application's: the registry refuses the name before it writes, for a new application, a put and an approval request.

import { cloudflareArtifact, cloudflareArtifactCodec, cloudflareStoredTargetCodec } from '@fabrika/provider-cloudflare'
import { createCloudflareControlProvider } from '@fabrika/provider-cloudflare/runner'
import type { ControlProvider, ProviderEnvelope } from '@fabrika/provider-contract'
import { describe, expect, test } from 'bun:test'
import { admitNewAppEnvPut, putAppEnvUseCase } from '../api/registry/environments'
import { registerAppUseCase } from '../api/registry/registration'
import { admitEnvironmentPut } from '../approval/requests/kinds/registry'
import { createHarness } from './helpers/harness'
import { allowAllAuth } from './helpers/iam'

const notDeployed = () => Promise.reject(new Error('not deployed here'))
const cloudflare = createCloudflareControlProvider({
	accountId: 'account',
	apiToken: 'token',
	runnerKey: 'runner-key',
	resolveSource: notDeployed,
	prepareClone: notDeployed,
	startRun: notDeployed,
	cancelRun: () => Promise.resolve(),
})
// The registrations here need no GitHub connection.
const provider: ControlProvider = { ...cloudflare, source: { binding: 'connection' } }

const target = (stateNamespace?: string): ProviderEnvelope => ({
	provider: 'cloudflare',
	version: cloudflareStoredTargetCodec.version,
	payload: cloudflareStoredTargetCodec.encode(stateNamespace === undefined ? {} : { stateNamespace }),
})
const artifact: ProviderEnvelope = {
	provider: 'cloudflare',
	version: cloudflareArtifactCodec.version,
	payload: cloudflareArtifactCodec.encode(cloudflareArtifact('fabrika.config.ts')),
}

const FOREIGN = 'keeps the deployment state of another application'

function open() {
	const { repositories } = createHarness()
	const c = { repositories, provider, auth: allowAllAuth(), signal: new AbortController().signal, reservedHosts: [] }
	return {
		repositories,
		register: (id: string, stateNamespace?: string) =>
			registerAppUseCase(c, { id, repoUrl: `https://github.com/acme/${id}`, env: 'prod', target: target(stateNamespace), artifact }),
		put: (id: string, env: string, stateNamespace?: string) => putAppEnvUseCase(c, id, env, { target: target(stateNamespace), artifact }),
		admit: async (id: string, env: string, stateNamespace?: string) => {
			const app = await repositories.registry.getApp(id)
			if (app === null) throw new Error(`no application ${id}`)
			await admitNewAppEnvPut(c, app, env, { target: target(stateNamespace), artifact })
		},
		request: (appId: string, env: string, stateNamespace?: string) =>
			admitEnvironmentPut(c, { appId, env, environment: { target: target(stateNamespace), artifact } }),
		stored: async (id: string, env: string) => (await repositories.registry.getAppEnv(id, env))?.provider_target_json,
	}
}

describe('the state namespace of a Cloudflare environment', () => {
	test("is refused when it is another application's default one, and nothing is written", async () => {
		const f = open()
		await f.register('shop')
		await expect(f.register('notes', 'shop-state')).rejects.toThrow(FOREIGN)
		expect(await f.repositories.registry.getApp('notes')).toBeNull()

		await f.register('notes')
		const before = await f.stored('notes', 'prod')
		await expect(f.put('notes', 'prod', 'shop-state')).rejects.toThrow(FOREIGN)
		expect(await f.stored('notes', 'prod')).toBe(before)
		await expect(f.put('notes', 'stage', 'shop-state')).rejects.toThrow(FOREIGN)
		expect(await f.repositories.registry.getAppEnv('notes', 'stage')).toBeNull()
		await expect(f.admit('notes', 'stage', 'shop-state')).rejects.toThrow(FOREIGN)
	})

	test('is refused when an environment of another application names it', async () => {
		const f = open()
		await f.register('shop', 'company-deploys')
		await f.register('notes')
		await expect(f.put('notes', 'prod', 'company-deploys')).rejects.toThrow(FOREIGN)
		await expect(f.admit('notes', 'stage', 'company-deploys')).rejects.toThrow(FOREIGN)
		await expect(f.register('blog', 'company-deploys')).rejects.toThrow(FOREIGN)
		// Its default one too, which it may still hold state in.
		await expect(f.put('notes', 'prod', 'shop-state')).rejects.toThrow(FOREIGN)
	})

	test('a new application is refused while an environment of another one names its default', async () => {
		const f = open()
		await f.register('notes', 'shop-state')
		// Also with a namespace of its own: once registered, its default would be refused to the application that uses it.
		for (const named of [undefined, 'shop-deploys']) {
			await expect(f.register('shop', named)).rejects.toThrow('an environment of another application keeps its deployment state in `shop-state`')
		}
		expect(await f.repositories.registry.getApp('shop')).toBeNull()
		await f.put('notes', 'prod', 'shop-state')
	})

	test('is refused when it is the default one of a registered application that has no environment', async () => {
		const f = open()
		await f.repositories.registry.createApp({ id: 'shop', repoUrl: 'github.com/acme/shop' })
		await expect(f.register('notes', 'shop-state')).rejects.toThrow(FOREIGN)
		await f.put('shop', 'prod')
	})

	test('is refused to an approval request that changes an environment', async () => {
		const f = open()
		await f.register('shop')
		await f.register('notes')
		await expect(f.request('notes', 'prod', 'shop-state')).rejects.toThrow(FOREIGN)
		await f.request('notes', 'prod', 'notes-deploys')
	})

	test("is refused when it is one of the platform's own", async () => {
		const f = open()
		await expect(f.register('notes', 'fabrika-iam-state')).rejects.toThrow('is a Fabrika platform resource')
		await expect(f.register('fabrika-iam')).rejects.toThrow('is a Fabrika platform resource')
	})

	test("the application's own stays free: its default by name, one its environments share, and an unchanged one", async () => {
		const f = open()
		await f.register('shop')
		await f.register('notes', 'notes-state')
		await f.put('notes', 'prod', 'notes-deploys')
		await f.put('notes', 'stage', 'notes-deploys')
		await f.put('notes', 'stage', 'notes-deploys')
		await f.admit('notes', 'qa', 'notes-deploys')
		expect(await f.stored('notes', 'stage')).toContain('notes-deploys')
	})
})
