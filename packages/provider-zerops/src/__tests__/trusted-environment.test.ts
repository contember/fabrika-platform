import { API_KEY_PREFIX } from '@fabrika/auth-core'
import {
	parseZeropsTrustedEnvironment,
	parseZeropsTrustedEnvironmentContract,
	zeropsTrustedEnvironmentContract,
} from '@fabrika/provider-zerops/trusted-environment'
import { expect, test } from 'bun:test'

const base = {
	FABRIKA_DATABASE_URL: 'postgresql://private-db/data',
	FABRIKA_CURSOR_KEY: 'private-cursor',
	FABRIKA_IAM_RPC_KEY: 'private-rpc',
	FABRIKA_DATA_IAM_KEY: 'private-data',
}

const fullCredentials = {
	...base,
	FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(32),
	FABRIKA_DATA_INSPECTION_KEY: 'i'.repeat(32),
	FABRIKA_PROBE_SOURCE_KEY: 's'.repeat(32),
}

test('public portable contract distinguishes exact bootstrap, full and configured integration requirements', () => {
	const bootstrap = zeropsTrustedEnvironmentContract('bootstrap', [])
	expect(parseZeropsTrustedEnvironment({ contract: bootstrap, credentials: base })).toEqual({ contract: bootstrap, credentials: base })
	const full = zeropsTrustedEnvironmentContract('full', ['FABRIKA_INTEGRATION_MAIL_KEY'])
	expect(full.formatVersion).toBe(2)
	const credentials = { ...fullCredentials, FABRIKA_INTEGRATION_MAIL_KEY: 'private-mail' }
	expect(parseZeropsTrustedEnvironment({ contract: full, credentials })).toEqual({ contract: full, credentials })
	for (
		const invalid of [
			{ ...bootstrap, mode: 'unknown' },
			{ ...bootstrap, formatVersion: 2 },
			{ ...bootstrap, unknown: true },
			{ ...bootstrap, requiredSecrets: [...bootstrap.requiredSecrets, 'FABRIKA_CANDIDATE_PROBE_KEY'] },
			{ ...full, requiredSecrets: full.requiredSecrets.filter(name => name !== 'FABRIKA_DATA_IAM_KEY') },
			{ ...full, requiredSecrets: [...full.requiredSecrets, 'FABRIKA_INTEGRATION_MAIL_KEY'] },
			{ ...full, requiredSecrets: [...full.requiredSecrets, 'FABRIKA_IAM_PROVISIONING_KEY'] },
		]
	) expect(() => parseZeropsTrustedEnvironmentContract(invalid)).toThrow()
})

test('private environment rejects missing, extra, empty and oversized credentials with bounded probe keys', () => {
	const contract = zeropsTrustedEnvironmentContract('full', [])
	const credentials = fullCredentials
	for (
		const invalid of [
			{ contract, credentials: base },
			{ contract, credentials: { ...credentials, DATABASE_URL: 'legacy' } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_IAM_KEY: '' } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_IAM_KEY: 12 } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_IAM_KEY: '€'.repeat(21_846) } },
			{ contract, credentials: { ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(31) } },
			{ contract, credentials: { ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(4097) } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_INSPECTION_ID: 'forbidden-runtime-id' } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_INSPECTION_KEY: 'i'.repeat(31) } },
			{ contract, credentials: { ...credentials, FABRIKA_PROBE_SOURCE_KEY: '€'.repeat(1366) } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_INSPECTION_KEY: credentials.FABRIKA_PROBE_SOURCE_KEY } },
			{ contract, credentials: { ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: credentials.FABRIKA_DATA_INSPECTION_KEY } },
			{ contract, credentials: { ...credentials, FABRIKA_IAM_RPC_KEY: credentials.FABRIKA_PROBE_SOURCE_KEY } },
			{ contract, credentials: { ...credentials, FABRIKA_DATA_IAM_KEY: credentials.FABRIKA_DATA_INSPECTION_KEY } },
			{ contract, credentials, source: 'caller-selected' },
		]
	) expect(() => parseZeropsTrustedEnvironment(invalid)).toThrow()
	expect(parseZeropsTrustedEnvironment({ contract, credentials: { ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(4096) } }).credentials)
		.toEqual({ ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: 'p'.repeat(4096) })
	expect(parseZeropsTrustedEnvironment({ contract, credentials: { ...credentials, FABRIKA_DATA_INSPECTION_KEY: '€'.repeat(11) } }).credentials)
		.toEqual({ ...credentials, FABRIKA_DATA_INSPECTION_KEY: '€'.repeat(11) })
})

test('historical full version one remains readable with its original credential contract and is not upgraded', () => {
	const contract = parseZeropsTrustedEnvironmentContract({
		formatVersion: 1,
		mode: 'full',
		requiredSecrets: [...Object.keys(base), 'FABRIKA_CANDIDATE_PROBE_KEY'],
	})
	const credentials = { ...base, FABRIKA_CANDIDATE_PROBE_KEY: '€'.repeat(4096) }
	expect(parseZeropsTrustedEnvironment({ contract, credentials })).toEqual({ contract, credentials })
	expect(() => parseZeropsTrustedEnvironment({ contract, credentials: fullCredentials })).toThrow()
	expect(() => parseZeropsTrustedEnvironmentContract({ ...contract, requiredSecrets: [...contract.requiredSecrets, 'FABRIKA_DATA_INSPECTION_KEY'] }))
		.toThrow()
})

test('full startup accepts the IAM source credential shape without shortening other authority keys', () => {
	const contract = zeropsTrustedEnvironmentContract('full', [])
	const key = `${API_KEY_PREFIX}${Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('base64url')}`
	expect(new TextEncoder().encode(key).byteLength).toBe(30)
	const credentials = { ...fullCredentials, FABRIKA_PROBE_SOURCE_KEY: key }
	expect(parseZeropsTrustedEnvironment({ contract, credentials }).credentials).toEqual(credentials)
	for (
		const invalid of [
			{ ...credentials, FABRIKA_PROBE_SOURCE_KEY: `${API_KEY_PREFIX}${'s'.repeat(26)}` },
			{ ...credentials, FABRIKA_PROBE_SOURCE_KEY: `${API_KEY_PREFIX}${'s'.repeat(28)}` },
			{ ...credentials, FABRIKA_PROBE_SOURCE_KEY: `xx_${'s'.repeat(27)}` },
			{ ...credentials, FABRIKA_PROBE_SOURCE_KEY: `${API_KEY_PREFIX}${'s'.repeat(26)}=` },
			{ ...credentials, FABRIKA_DATA_INSPECTION_KEY: key },
			{ ...credentials, FABRIKA_CANDIDATE_PROBE_KEY: key },
			{ ...credentials, FABRIKA_IAM_RPC_KEY: key },
			{ ...credentials, FABRIKA_DATA_IAM_KEY: key },
		]
	) expect(() => parseZeropsTrustedEnvironment({ contract, credentials: invalid })).toThrow()
})

test('the public contract entrypoint bundles without Node or private compiler dependencies', async () => {
	const child = Bun.spawn([
		Bun.which('bun') ?? 'bun',
		'--eval',
		`
		const bundle = await Bun.build({ entrypoints: [${JSON.stringify(`${import.meta.dir}/../trusted-environment.ts`)}], target: 'browser' })
		if (!bundle.success || bundle.logs.length !== 0) {
			console.error(bundle.logs)
			process.exit(1)
		}
	`,
	], { stdout: 'pipe', stderr: 'pipe' })
	const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()])
	expect(stderr).toBe('')
	expect(exitCode).toBe(0)
})
