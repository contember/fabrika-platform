import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { CONTROL_REPOSITORY_PREFIX } from '../installation/template'
import { AZURE_NAMESPACE_PROXY_TASK, AZURE_PROXY_DOCKERFILE, azureNamespaceProxyBuildRun } from '../proxy-build'
import { azureEnvironmentResources, azureNamespaceResources } from '../resources'

const TOKEN = '0f8fad5b-d9cb-469f-a165-70867728950e'
const input = { namespace: { id: 'shared', env: 'prod' }, buildToken: TOKEN, sourcePath: 'source/202612220000/archive.tar.gz' }

describe("a namespace proxy's build", () => {
	test("runs the commit's own recipe, and its one value is the image", () => {
		expect(azureNamespaceProxyBuildRun(input)).toEqual({
			kind: 'encodedTask',
			sourcePath: input.sourcePath,
			timeoutSeconds: 3600,
			cpu: 2,
			taskYaml: AZURE_NAMESPACE_PROXY_TASK,
			values: [{ name: 'image', value: `fabrika/apps/namespace_proxy/n6-shared-prod:run-${TOKEN}`, secret: false }],
		})
		expect(AZURE_NAMESPACE_PROXY_TASK).toContain(
			'  - build: --platform linux/amd64 --file packages/proxy/Dockerfile --tag $Registry/{{.Values.image}} .\n',
		)
		// A recipe that moved would fail every build, at the registry only.
		expect(existsSync(join(import.meta.dir, '../../../..', AZURE_PROXY_DOCKERFILE))).toBe(true)
	})

	test("gives it neither IAM's login route nor a trusted range", () => {
		expect(AZURE_NAMESPACE_PROXY_TASK).not.toMatch(/SESSION_OWNER|TRUSTED_PROXIES|build-arg/)
	})

	test('pushes where Control may, to a repository no application can have', () => {
		const { proxyApp, proxyRepository } = azureNamespaceResources('shared', 'prod')
		expect(proxyRepository.startsWith(CONTROL_REPOSITORY_PREFIX)).toBe(true)
		expect(() => azureEnvironmentResources('namespace_proxy', 'n6-shared-prod')).toThrow('not one this provider names resources by')
		// The same id and environment as an application's still makes another container app.
		expect(proxyApp).toBe('p6-shared-prod')
		expect(proxyApp).not.toBe(azureEnvironmentResources('shared', 'prod').containerApp)
	})

	test('refuses a token or a namespace that could leave the value it is rendered into', () => {
		expect(() => azureNamespaceProxyBuildRun({ ...input, buildToken: `${TOKEN}'` })).toThrow('not a UUID')
		expect(() => azureNamespaceProxyBuildRun({ ...input, namespace: { id: "shared'", env: 'prod' } })).toThrow('names resources by')
	})
})
