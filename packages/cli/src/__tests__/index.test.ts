import { generatedEntry } from '@fabrika/app/build'
import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseCliArgs, providerFromConfig, runCli } from '..'

const zeropsConfig = resolve(import.meta.dir, '../../../../examples/zerops-app/fabrika.config.ts')

describe('unified CLI parsing', () => {
	test('extracts the command area, command, provider, and provider-owned arguments', () => {
		expect(parseCliArgs(['app', 'build', '--provider=zerops', '--env=prod', '--output=artifact.json'])).toEqual({
			area: 'app',
			command: 'build',
			provider: 'zerops',
			rest: ['--env=prod', '--output=artifact.json'],
			help: false,
		})
	})

	test('keeps positional provider arguments after the command', () => {
		expect(parseCliArgs(['platform', 'init', '--provider=cloudflare', 'acme'])).toEqual({
			area: 'platform',
			command: 'init',
			provider: 'cloudflare',
			rest: ['acme'],
			help: false,
		})
	})

	test('routes builder arguments through the builder namespace', () => {
		expect(parseCliArgs(['builder', 'gate', 'open', 'vision', '--view', 'vision.jsx'])).toEqual({
			area: 'builder',
			command: 'gate',
			provider: undefined,
			rest: ['open', 'vision', '--view', 'vision.jsx'],
			help: false,
		})
	})

	test('shows builder-specific help', async () => {
		const lines: string[] = []
		const info = console.info
		console.info = (message?: unknown): void => void lines.push(String(message))
		try {
			await runCli(['builder', '--help'])
		} finally {
			console.info = info
		}
		expect(lines.join('\n')).toContain('fabrika builder init')
		expect(lines.join('\n')).not.toContain('fabrika platform install')
	})
})

describe('provider inference', () => {
	test('reads the provider tag produced by defineApp()', async () => {
		expect(await providerFromConfig([`--config=${zeropsConfig}`])).toBe('zerops')
	})

	test("dispatches by the inferred provider, and the provider's own CLI module answers what it does not offer", async () => {
		await expect(runCli(['app', 'deploy', `--config=${zeropsConfig}`])).rejects.toThrow(
			'zerops app tooling does not support `app deploy`',
		)
	})

	test('rejects an explicit provider that conflicts with defineApp()', async () => {
		await expect(runCli(['app', 'deploy', '--provider=cloudflare', `--config=${zeropsConfig}`])).rejects.toThrow(
			'App config belongs to provider "zerops", but --provider=cloudflare was requested.',
		)
	})
})

describe('app build for a contract application', () => {
	// Under this package, so the build's compile of the contract resolves `@fabrika/app`.
	const withRoot = async (contract: boolean, run: (config: string, root: string) => Promise<void>): Promise<void> => {
		const root = mkdtempSync(join(import.meta.dir, '.tmp-cli-'))
		const stderr = console.error
		console.error = () => {}
		try {
			if (contract) {
				mkdirSync(join(root, 'src'))
				writeFileSync(
					join(root, 'fabrika.contract.ts'),
					[
						"import { defineApp, defineVocabulary } from '@fabrika/app/contract'",
						"const app = defineApp(defineVocabulary({ app: 'notes', dimensions: {}, actions: {}, roles: {} }))",
						"export const contract = app.contract((c) => ({ health: c.health('/healthz') }))",
						'',
					].join('\n'),
				)
				writeFileSync(
					join(root, 'src', 'app.ts'),
					"import { serve } from '@fabrika/app/implement'\nimport { contract } from '../fabrika.contract'\n\nexport default serve(contract, { database: null })\n",
				)
			}
			await run(join(root, 'fabrika.config.ts'), root)
		} finally {
			console.error = stderr
			rmSync(root, { recursive: true, force: true })
		}
	}

	test('writes the Worker entrypoint next to fabrika.contract.ts on Cloudflare', async () => {
		await withRoot(true, async (config, root) => {
			await runCli(['app', 'build', '--provider=cloudflare', `--config=${config}`])
			expect(readFileSync(join(root, 'fabrika', 'entry.generated.ts'), 'utf8')).toBe(generatedEntry('cloudflare'))
			expect(readFileSync(join(root, 'fabrika', 'contract.generated.ts'), 'utf8')).toContain('export const approvedContract: string = ')
		})
	})

	const POSTGRES_CONFIG =
		"import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes', database: { kind: 'postgres', provisioningSecret: 'NOTES_DB' } })\n"
	const SQLITE_CONFIG = "import { defineApp } from '@fabrika/provider-cloudflare'\n\nexport default defineApp({ id: 'notes' })\n"

	test('writes the Postgres entry on Cloudflare only when the deploy asks for it, and refuses otherwise', async () => {
		await withRoot(true, async (config, root) => {
			writeFileSync(config, POSTGRES_CONFIG)
			await expect(runCli(['app', 'build', `--config=${config}`])).rejects.toThrow(
				"keeps the application's data in Postgres through Hyperdrive, and the deploy did not ask for --database=postgres: the platform deploying it composes no database. Upgrade the platform to release",
			)
			expect(existsSync(join(root, 'fabrika'))).toBe(false)
			await runCli(['app', 'build', `--config=${config}`, '--database=postgres'])
			expect(readFileSync(join(root, 'fabrika', 'entry.generated.ts'), 'utf8')).toBe(generatedEntry('cloudflare-postgres'))
		})
	})

	test('refuses --database=postgres for an application on its SQLite, and on Zerops, and a second or unknown value', async () => {
		await withRoot(true, async (config, root) => {
			writeFileSync(config, SQLITE_CONFIG)
			await expect(runCli(['app', 'build', `--config=${config}`, '--database=postgres'])).rejects.toThrow(
				"chooses no Postgres database; the application runs on its Durable Object's SQLite",
			)
			await expect(runCli(['app', 'build', `--config=${config}`, '--database=mysql'])).rejects.toThrow('--database=mysql: expected sqlite or postgres')
			await expect(runCli(['app', 'build', `--config=${config}`, '--database=sqlite', '--database=postgres'])).rejects.toThrow(
				'--database=: give it once',
			)
			expect(existsSync(join(root, 'fabrika'))).toBe(false)
			// The SQLite entry stays what it was, asked for or not.
			await runCli(['app', 'build', `--config=${config}`, '--database=sqlite'])
			expect(readFileSync(join(root, 'fabrika', 'entry.generated.ts'), 'utf8')).toBe(generatedEntry('cloudflare'))
		})
		await expect(runCli(['app', 'build', '--env=prod', `--config=${zeropsConfig}`, '--database=postgres'])).rejects.toThrow(
			'--database chooses the database of an application on Cloudflare only',
		)
	})

	test('refuses a config whose loaded database the static read does not see', async () => {
		await withRoot(true, async (config, root) => {
			writeFileSync(
				config,
				"import { defineApp } from '@fabrika/provider-cloudflare'\n\nconst database = { kind: 'postgres' as const, provisioningSecret: 'NOTES_DB' }\nexport default defineApp({ id: 'notes', ...(true ? { database } : {}) })\n",
			)
			await expect(runCli(['app', 'build', `--config=${config}`, '--database=postgres'])).rejects.toThrow(
				'names a `database` when it loads, and the static read that Control, the checker and the build share does not see it',
			)
			expect(existsSync(join(root, 'fabrika'))).toBe(false)
		})
	})

	test('still refuses app build on Cloudflare for an application without a contract', async () => {
		await withRoot(false, async (config, root) => {
			await expect(runCli(['app', 'build', '--provider=cloudflare', `--config=${config}`])).rejects.toThrow(
				'Cloudflare app tooling does not support `app build`',
			)
			expect(existsSync(join(root, 'fabrika'))).toBe(false)
		})
	})
})

describe('provider CLI modules', () => {
	test('a provider without namespaces answers that it has none, from its own module', async () => {
		await expect(runCli(['namespace', 'plan', '--provider=cloudflare'])).rejects.toThrow('Provider cloudflare does not expose deployment namespaces')
	})

	test('app and namespace commands take a provider id, never a module specifier', async () => {
		await expect(runCli(['namespace', 'plan', '--provider=@vendor/provider/cli'])).rejects.toThrow('takes a provider id')
	})

	test('names the package to add when the provider CLI package is not installed', async () => {
		await expect(runCli(['namespace', 'plan', '--provider=nonexistent'])).rejects.toThrow(
			'`fabrika namespace` needs @fabrika/provider-nonexistent, which is not installed.',
		)
	})

	test("`namespace --help` with a provider shows the provider's commands", async () => {
		const lines: string[] = []
		const info = console.info
		console.info = (message?: unknown): void => void lines.push(String(message))
		try {
			await runCli(['namespace', '--provider=zerops', '--help'])
		} finally {
			console.info = info
		}
		expect(lines.join('\n')).toContain('--preset=<cheap|mid|full>')
	})
})

describe('installation capabilities', () => {
	test('routes every Zerops platform command to the provider, argument parsing included', async () => {
		// Each rejection below comes from the INSTALLATION's own argument parsing, not from this router —
		// which is what proves the routing reached it. `init` scaffolds the operator's sidecar repository
		// and `deploy` runs the whole ordered sequence; neither creates an installation.
		await expect(runCli(['platform', 'init', '--provider=zerops'])).rejects.toThrow('requires an installation name')
		await expect(runCli(['platform', 'deploy', '--provider=zerops', '--source-dir=fixture-checkout'])).rejects.toThrow('FABRIKA_ZEROPS_PROJECT_ID')
	})

	test('routes `platform admin` generically to every installation that declares it', async () => {
		// Routing is the contract's job, not this router's: `admin` reaches each installation because it
		// declares the capability, and each rejection comes from that installation's own argument parsing.
		await expect(runCli(['platform', 'admin', '--provider=zerops', '--email=operator@example.test'])).rejects.toThrow(
			'FABRIKA_PLATFORM_IAM_HOST',
		)
		await expect(runCli(['platform', 'admin', '--provider=cloudflare'])).rejects.toThrow('name ONE account')
	})

	test('routes `platform upgrade` the same way, and Cloudflare needs no code to refuse it', async () => {
		// The contract gained a verb; Cloudflare's `commands` did not, so the router answers with that
		// provider's usage and no Cloudflare code was written for `upgrade` at all.
		await expect(runCli(['platform', 'upgrade', '--provider=zerops', '--to=main', 'test'])).rejects.toThrow('is not a published tag')
		await expect(runCli(['platform', 'upgrade', '--provider=cloudflare'])).rejects.toThrow(
			'cloudflare installation does not support `platform upgrade`',
		)
	})

	test('refuses every command of a provider that cannot hold the data jurisdiction the installation states', async () => {
		const root = mkdtempSync(join(import.meta.dir, '.tmp-cli-'))
		const before = process.env['GITHUB_WORKSPACE']
		process.env['GITHUB_WORKSPACE'] = root
		try {
			const deploy = (provider: string) => runCli(['platform', 'deploy', `--provider=${provider}`, '--source-dir=fixture-checkout'])
			await expect(deploy('zerops')).rejects.toThrow('FABRIKA_ZEROPS_PROJECT_ID')
			writeFileSync(join(root, 'data-jurisdiction.json'), '{"jurisdiction":"eu"}')
			await expect(deploy('zerops')).rejects.toThrow('zerops: this installation states a data jurisdiction in data-jurisdiction.json')
			await expect(deploy('cloudflare')).rejects.toThrow('Missing --runner-config')
		} finally {
			if (before === undefined) delete process.env['GITHUB_WORKSPACE']
			else process.env['GITHUB_WORKSPACE'] = before
			rmSync(root, { recursive: true, force: true })
		}
	})

	test('forwards a value-less provider flag verbatim, `--yes` included', async () => {
		expect(parseCliArgs(['platform', 'install', '--provider=zerops', '--yes'])).toEqual({
			area: 'platform',
			command: 'install',
			provider: 'zerops',
			rest: ['--yes'],
			help: false,
		})
		// And the installation accepts it: this rejection is the missing project id, not `--yes` being
		// refused as an unknown option, which is what an unrouted flag would produce.
		await expect(runCli(['platform', 'install', '--provider=zerops', '--yes', '--source-dir=fixture-checkout'])).rejects.toThrow(
			'FABRIKA_ZEROPS_PROJECT_ID',
		)
	})

	test('names the package to add when the installation package is not installed', async () => {
		// The builder and the providers are optional peers resolved the same way; the release pack witness runs
		// `fabrika builder` in an application without @fabrika/builder.
		await expect(runCli(['platform', 'init', '--provider=@fabrika/not-installed/installation'])).rejects.toThrow(
			'`fabrika platform init --provider=@fabrika/not-installed/installation` needs @fabrika/not-installed, which is not installed. '
				+ 'Add it: bun add -d @fabrika/not-installed',
		)
	})

	test('`--help` on a platform command shows the INSTALLATION surface, not this router', async () => {
		const lines: string[] = []
		const info = console.info
		console.info = (message?: unknown): void => void lines.push(String(message))
		try {
			await runCli(['platform', 'deploy', '--provider=zerops', '--help'])
		} finally {
			console.info = info
		}
		expect(lines.join('\n')).toContain('--project-id')
		expect(lines.join('\n')).not.toContain('fabrika — application platform CLI')
	})
})
