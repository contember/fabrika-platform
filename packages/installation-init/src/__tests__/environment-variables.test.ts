import { describe, expect, test } from 'bun:test'
import { environmentSecretNames, environmentVariables } from '../environment'
import type { ShellAttempt, ShellStep } from '../shell'

/** A `gh` that answers one call with `answer` and records what it was asked. */
const gh = (answer: ShellAttempt) => {
	const asked: ShellStep[] = []
	return {
		asked,
		attempt: (step: ShellStep): Promise<ShellAttempt> => {
			asked.push(step)
			return Promise.resolve(answer)
		},
	}
}

describe("a GitHub Environment's variables", () => {
	test('reads every page as name and value', async () => {
		const fake = gh({ exitCode: 0, stdout: '{"name":"FABRIKA_CONTROL_DOMAIN","value":"fabrika.example.com"}\n{"name":"X","value":""}\n', stderr: '' })
		expect(await environmentVariables('acme/platform', 'acme', fake.attempt)).toEqual({ FABRIKA_CONTROL_DOMAIN: 'fabrika.example.com', X: '' })
		expect(fake.asked[0]?.args).toEqual([
			'api',
			'--paginate',
			'repos/acme/platform/environments/acme/variables',
			'--jq',
			'.variables[] | {name, value}',
		])
	})

	test('an Environment with no variables is empty, and one that does not exist is null', async () => {
		expect(await environmentVariables('acme/platform', 'acme', gh({ exitCode: 0, stdout: '', stderr: '' }).attempt)).toEqual({})
		const missing = gh({ exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })
		expect(await environmentVariables('acme/platform', 'acme', missing.attempt)).toBeNull()
	})

	test('any other failure throws: whether an installation exists is never guessed', async () => {
		const denied = gh({ exitCode: 1, stdout: '', stderr: 'gh: Resource not accessible by integration (HTTP 403)' })
		await expect(environmentVariables('acme/platform', 'acme', denied.attempt)).rejects.toThrow(
			'`gh api repos/acme/platform/environments/acme/variables` failed',
		)
	})
})

describe("the names of a GitHub Environment's secrets", () => {
	test('reads every page', async () => {
		const fake = gh({ exitCode: 0, stdout: 'FABRIKA_CONTROL_VAULT_KEY\nFABRIKA_RUNNER_KEY\n', stderr: '' })
		expect(await environmentSecretNames('acme/platform', 'acme', fake.attempt)).toEqual(['FABRIKA_CONTROL_VAULT_KEY', 'FABRIKA_RUNNER_KEY'])
		expect(fake.asked[0]?.args).toEqual(['api', '--paginate', 'repos/acme/platform/environments/acme/secrets', '--jq', '.secrets[].name'])
	})

	test('an Environment that holds none, or does not exist, has none', async () => {
		expect(await environmentSecretNames('acme/platform', 'acme', gh({ exitCode: 0, stdout: '', stderr: '' }).attempt)).toEqual([])
		const missing = gh({ exitCode: 1, stdout: '', stderr: 'gh: Not Found (HTTP 404)' })
		expect(await environmentSecretNames('acme/platform', 'acme', missing.attempt)).toEqual([])
	})

	test('any other failure throws', async () => {
		for (
			const stderr of ['gh: Must have admin rights to Repository. (HTTP 403)', 'gh: Bad credentials (HTTP 401)', 'error connecting to api.github.com']
		) {
			await expect(environmentSecretNames('acme/platform', 'acme', gh({ exitCode: 1, stdout: '', stderr }).attempt)).rejects.toThrow(
				'`gh api repos/acme/platform/environments/acme/secrets` failed',
			)
		}
	})
})
