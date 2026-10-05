import { describe, expect, test } from 'bun:test'
import { createRuntime } from '../node/runtime'
import { createFetchHandler } from '../node/server'

const callerKey = 'private-runtime-selection-caller-'.repeat(2)
const bridge = {
	namespaceId: 'runtime-namespace',
	projectId: 'trusted-project',
	proxyServiceId: 'runtime-proxy',
	sourceServiceId: 'project-local-source',
	sourceUrl: 'http://project-local-source:3000',
	relayKey: 'project-local-source-relay-key-'.repeat(2),
	candidateProbeKey: 'project-local-candidate-probe-key-'.repeat(2),
}
const namespace = {
	namespaceId: bridge.namespaceId,
	projectId: bridge.projectId,
	proxyServiceId: bridge.proxyServiceId,
	proxyBuildFromGit: 'https://github.com/example/platform',
	proxyBuildCommitSha: 'a'.repeat(40),
	approvedManifestJson: '{"apps":[]}',
	approvedProxyVersionId: 'original-proxy-version',
}
function environment(): Record<string, string | undefined> {
	return {
		ENVIRONMENT: 'stage',
		FABRIKA_CONTROL_DATABASE_URL: 'postgres://user:password@127.0.0.1:1/fabrika',
		FABRIKA_CONTROL_RUN_LOGS_BUCKET: 'run-logs',
		FABRIKA_CONTROL_RUN_LOGS_ACCESS_KEY_ID: 'access-key',
		FABRIKA_CONTROL_RUN_LOGS_SECRET_ACCESS_KEY: 'secret-key',
		FABRIKA_IAM_RPC_URL: 'http://iam:3000',
		FABRIKA_IAM_RPC_KEY: 'iam-rpc-key-at-least-32-characters',
		FABRIKA_ZEROPS_ACCESS_TOKEN: 'zt-placeholder',
		FABRIKA_ZEROPS_CLIENT_ID: 'operator-client',
		FABRIKA_ZEROPS_PROXY_BUILD_FROM_GIT: namespace.proxyBuildFromGit,
		FABRIKA_ZEROPS_PROXY_IAM_URL: 'https://iam.example.test',
		FABRIKA_ZEROPS_PROXY_IAM_KEY: 'separate-proxy-iam-key-'.repeat(2),
		FABRIKA_ZEROPS_SOURCE_URL: 'http://source:3000',
		FABRIKA_ZEROPS_SOURCE_RPC_KEY: 'source-rpc-key-at-least-32-characters',
		FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY: 'separate-prepared-artifact-key-'.repeat(2),
		FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES: JSON.stringify([namespace]),
		FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES: JSON.stringify([bridge]),
		FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS: JSON.stringify([{
			key: callerKey,
			namespaceId: bridge.namespaceId,
			appId: 'app',
			env: 'preview',
		}]),
	}
}
function request(key: string, body: unknown): Request {
	return new Request('http://control/private/runtime-selection/predecessor', {
		method: 'POST',
		headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
		body: JSON.stringify(body),
	})
}

describe('native runtime selection process composition', () => {
	test('mounts actual private selection admission before the public app and refuses unauthorized scope without reaching SQL', async () => {
		const runtime = createRuntime(environment())
		try {
			expect(runtime.runtimeSelection).toBeDefined()
			const fetch = createFetchHandler(runtime.env, runtime.provider, runtime.sourceConnection)
			expect((await fetch(request('unknown-private-selection-caller-'.repeat(2), {}))).status).toBe(401)
			expect((await fetch(request(callerKey, { namespaceId: bridge.namespaceId, appId: 'foreign', env: 'preview' }))).status).toBe(403)
			expect((await fetch(request(callerKey, { namespaceId: bridge.namespaceId, appId: 'app', env: 'preview', target: 'http://foreign' }))).status).toBe(
				400,
			)
		} finally {
			await runtime.shutdown()
		}
	})

	test('an absent group leaves private selection paths at 404 instead of the SPA', async () => {
		const source = environment()
		delete source.FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES
		delete source.FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES
		delete source.FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS
		const runtime = createRuntime(source)
		try {
			expect(runtime.runtimeSelection).toBeUndefined()
			const fetch = createFetchHandler(runtime.env, runtime.provider, runtime.sourceConnection)
			expect((await fetch(request(callerKey, {}))).status).toBe(404)
		} finally {
			await runtime.shutdown()
		}
	})

	for (
		const name of [
			'FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES',
			'FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS',
			'FABRIKA_CONTROL_ZEROPS_RUNTIME_NAMESPACES',
			'FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY',
		]
	) {
		test(`partial selection configuration refuses startup without ${name}`, () => {
			const source = environment()
			delete source[name]
			expect(() => createRuntime(source)).toThrow()
		})
	}

	for (const name of ['FABRIKA_IAM_RPC_KEY', 'FABRIKA_ZEROPS_SOURCE_PREPARED_ARTIFACT_KEY', 'FABRIKA_ZEROPS_PROXY_IAM_KEY']) {
		test(`selection credentials cannot reuse ${name}`, () => {
			const source = environment(), key = source[name]
			source.FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS = JSON.stringify([{ key, namespaceId: bridge.namespaceId, appId: 'app', env: 'preview' }])
			expect(() => createRuntime(source)).toThrow()
			source.FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS = environment().FABRIKA_CONTROL_ZEROPS_RUNTIME_SELECTION_CALLERS
			source.FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES = JSON.stringify([{ ...bridge, relayKey: key }])
			expect(() => createRuntime(source)).toThrow()
		})
	}

	test('caller and Source bridge credentials must be distinct', () => {
		const source = environment()
		source.FABRIKA_CONTROL_ZEROPS_RUNTIME_PROBE_BRIDGES = JSON.stringify([{ ...bridge, candidateProbeKey: callerKey }])
		expect(() => createRuntime(source)).toThrow()
	})
})
