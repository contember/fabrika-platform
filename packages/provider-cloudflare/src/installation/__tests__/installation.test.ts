import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cloudflareInstallationCli } from '../installation'

const VARIABLE = 'FABRIKA_PLATFORM_MCP_CLIENTS_JSON'
const saved = process.env[VARIABLE]

afterEach(() => {
	if (saved === undefined) delete process.env[VARIABLE]
	else process.env[VARIABLE] = saved
})

describe('the control-plane stage', () => {
	test('refuses a set OAuth client list before any component deploys', async () => {
		process.env[VARIABLE] = '[{"provider":"claude","clientId":"https://claude.example.org/oauth/client.json","redirectUris":[]}]'
		const info = spyOn(console, 'info').mockImplementation(() => {})
		try {
			// The component's config does not exist: a refusal after the component loop would fail on it instead.
			await expect(cloudflareInstallationCli.run('plan', ['--component-config=missing/fabrika.config.ts'])).rejects.toThrow(
				`${VARIABLE} is set, and this release no longer reads it`,
			)
			expect(info.mock.calls.flat().some((line) => String(line).includes('▸'))).toBe(false)
		} finally {
			info.mockRestore()
		}
	})
	test('ends with what needs the operator, such as an exception that ends soon, also when it fails', async () => {
		// Inside the package, so that the component's config resolves its imports.
		const dir = await mkdtemp(join(import.meta.dir, 'component-'))
		const variables = {
			FABRIKA_DATA_JURISDICTION_FILE: join(dir, 'data-jurisdiction.json'),
			CLOUDFLARE_ACCOUNT_ID: 'acc',
			CLOUDFLARE_API_TOKEN: 'token',
		}
		const before = Object.keys(variables).map((name) => [name, process.env[name]] as const)
		const info = spyOn(console, 'info').mockImplementation(() => {})
		const log = spyOn(console, 'log').mockImplementation(() => {})
		const error = spyOn(console, 'error').mockImplementation(() => {})
		const request = spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'))
		try {
			Object.assign(process.env, variables)
			const until = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10)
			const exceptions = [{ resource: 'email:resend', reason: 'mail', by: 'an operator', until }]
			await writeFile(variables.FABRIKA_DATA_JURISDICTION_FILE, JSON.stringify({ jurisdiction: 'eu', exceptions }))
			await writeFile(
				join(dir, 'fabrika.config.ts'),
				`import { Worker } from 'oblaka-iac'
import { defineApp } from '../../..'
export default defineApp({
	id: 'part',
	resources: () => new Worker({ dir: '.', name: 'part', main: 'worker.ts', compatibility_flags: [], vars: { FABRIKA_EMAIL_PROVIDER: 'resend' }, bindings: {} }),
})
`,
			)
			await expect(cloudflareInstallationCli.run('plan', [`--component-config=${join(dir, 'fabrika.config.ts')}`])).rejects.toThrow('deployment failed')
			const shown = error.mock.calls.flat().join('\n')
			expect(shown).toContain('Needs attention (1):')
			expect(shown).toContain(`Allowed until ${until}: mail`)
		} finally {
			for (const mock of [info, log, error, request]) mock.mockRestore()
			for (const [name, value] of before) {
				if (value === undefined) delete process.env[name]
				else process.env[name] = value
			}
			await rm(dir, { recursive: true, force: true })
		}
	})
})
