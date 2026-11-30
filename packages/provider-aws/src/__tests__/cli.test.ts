// `fabrika app register` on AWS: the manifest is the contract's digest and its health endpoint, read from the checkout
// by the static reader Control reads a commit with, so it names the digest `compileContract` gives the same contract.

import { compileContract, defineContract } from '@fabrika/app/contract'
import { contractDigest } from '@fabrika/auth-core'
import { isAppCli } from '@fabrika/provider-contract/app-cli'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { appCli, awsRegistrationManifest } from '../cli'
import { AWS_APP_ARTIFACT_VERSION, awsAppArtifactCodec } from '../codecs'

const authoringUrl = pathToFileURL(resolve(import.meta.dir, '../authoring.ts')).href

const HELLO_CONTRACT = `import { defineContract } from '@fabrika/app/contract'

export const contract = defineContract({ app: 'hello', dimensions: {}, actions: {}, roles: {} }, (c) => ({
	health: c.health('/healthz'),
}))
`

/** The same contract, evaluated. */
const hello = defineContract({ app: 'hello', dimensions: {}, actions: {}, roles: {} }, (c) => ({ health: c.health('/healthz') }))

const roots: string[] = []
const realCwd = process.cwd()

afterEach(async () => {
	process.chdir(realCwd)
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

/**
 * An application root holding `files`, made the working directory, and the config path `fabrika` takes there when no
 * `--config` is given.
 */
async function application(files: Readonly<Record<string, string>>): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), 'fabrika-aws-cli-'))
	roots.push(root)
	for (const [path, text] of Object.entries(files)) await writeFile(join(root, path), text)
	process.chdir(root)
	return './fabrika.config.ts'
}

/** The message `awsRegistrationManifest` fails with for `config`. */
async function refusal(config: string): Promise<string> {
	try {
		await awsRegistrationManifest({ config, env: 'prod' })
	} catch (error) {
		return error instanceof Error ? error.message : ''
	}
	throw new Error('the manifest was not refused')
}

describe('fabrika app register on AWS', () => {
	test('the manifest is the contract digest compileContract gives, and the health path, under the version the codec reads', async () => {
		const config = await application({ 'fabrika.contract.ts': HELLO_CONTRACT })
		const text = await awsRegistrationManifest({ config, env: 'prod' })
		const manifest: unknown = JSON.parse(text)
		expect(manifest).toEqual({
			manifestVersion: AWS_APP_ARTIFACT_VERSION,
			contractDigest: contractDigest(compileContract(hello, {})),
			healthPath: '/healthz',
		})
		expect(awsAppArtifactCodec.decode(JSON.parse(text))).toEqual({ contractDigest: contractDigest(compileContract(hello, {})), healthPath: '/healthz' })
		expect(text.endsWith('\n')).toBe(true)
		// One manifest for every environment.
		expect(await awsRegistrationManifest({ config, env: 'staging' })).toBe(text)
	})

	test('an AWS config of the same application is accepted; one of another application or provider is refused', async () => {
		const own = `import { defineApp } from ${JSON.stringify(authoringUrl)}\nexport default defineApp({ id: 'hello' })\n`
		const accepted = await application({ 'fabrika.contract.ts': HELLO_CONTRACT, 'fabrika.config.ts': own })
		expect(JSON.parse(await awsRegistrationManifest({ config: accepted, env: 'prod' }))).toMatchObject({ healthPath: '/healthz' })

		const other = `import { defineApp } from ${JSON.stringify(authoringUrl)}\nexport default defineApp({ id: 'notes' })\n`
		const mismatched = await application({ 'fabrika.contract.ts': HELLO_CONTRACT, 'fabrika.config.ts': other })
		expect(await refusal(mismatched)).toContain('the contract declares app `hello`')

		const foreign = await application({ 'fabrika.contract.ts': HELLO_CONTRACT, 'fabrika.config.ts': "export default { id: 'hello' }\n" })
		expect(await refusal(foreign)).toContain('must default-export defineApp({ id })')
	})

	test('a contract without a health endpoint, or no contract at all, is refused', async () => {
		const unhealthy =
			"import { defineContract } from '@fabrika/app/contract'\n\nexport const contract = defineContract({ app: 'hello', dimensions: {}, actions: {}, roles: {} }, (c) => ({}))\n"
		expect(await refusal(await application({ 'fabrika.contract.ts': unhealthy }))).toContain('needs a health endpoint')
		expect(await refusal(await application({}))).toContain('fabrika.contract.ts is missing')
	})

	test('a config named by --config must exist; only the default path may be absent', async () => {
		await application({ 'fabrika.contract.ts': HELLO_CONTRACT })
		expect(await refusal('./fabrika.config.tsx')).toContain('fabrika.config.tsx is not a file')
		expect(JSON.parse(await awsRegistrationManifest({ config: './fabrika.config.ts', env: 'prod' }))).toMatchObject({ healthPath: '/healthz' })
	})

	test('the module is an app CLI for the aws provider, with registration only', () => {
		expect(isAppCli(appCli)).toBe(true)
		expect(appCli.provider).toBe('aws')
		expect(appCli.build).toBeUndefined()
		expect(appCli.deploy).toBeUndefined()
	})
})
