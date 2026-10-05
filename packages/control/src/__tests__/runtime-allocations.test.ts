import { uuidv7 } from '@fabrika/auth-core'
import { zeropsRuntimeAllocationSha256 } from '@fabrika/provider-zerops'
import { describe, expect, test } from 'bun:test'
import type { BuilderBinding } from '../../../builder-hosted-spike/src/bindings'
import { createRuntimeAllocationHttp } from '../node/runtime-allocation-http'
import { hasPostgres } from './helpers/postgres'
import { initializeControlRuntimeAllocationFixture } from './helpers/runtime-allocation'

function identity() {
	const binding: BuilderBinding = {
		id: uuidv7(),
		organizationId: 'test-organization',
		repository: { owner: 'example', name: 'demo', baseBranch: 'main', connectionId: 'original-private-source-connection' },
		application: { appId: 'demo', environment: 'preview' },
		sourceBindingId: uuidv7(),
		executionTarget: { provider: 'zerops', version: 1, payload: {} },
		dataRegistrationId: 'data-registration',
		dataConstraintsDigest: 'a'.repeat(64),
	}
	return { binding, revision: { id: uuidv7(), projectId: uuidv7(), digest: 'b'.repeat(64) } }
}

for (const backend of ['sqlite', 'postgres'] satisfies Array<'sqlite' | 'postgres'>) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`actual Control allocation and Source effect custody on ${backend}`, () => {
		test('real native allocation precedes read-only exact compiler binding; retries keep original selection and Source effects', async () => {
			const operationId = uuidv7()
			const h = await initializeControlRuntimeAllocationFixture({ ...identity(), backend, operationId })
			try {
				expect(h.input.operationId).toBe(operationId)
				expect(h.receipt.request.allocationId).toBe(operationId)
				const signal = h.native.signal, originalCalls = [...h.native.calls]
				const lookup = {
					bindingId: h.input.bindingId,
					operationId: h.input.operationId,
					revisionId: h.input.revisionId,
					revisionDigest: h.input.revisionDigest,
					appId: h.template.appId,
					env: h.template.env,
					allocationSha256: zeropsRuntimeAllocationSha256(h.receipt),
					proxyArtifactBinding: h.proxyArtifactBinding,
				}
				expect(await h.allocations.resolveProxyArtifactBinding(lookup, signal)).toEqual(h.proxyArtifactBinding)
				expect(
					await h.allocations.read({
						bindingId: h.input.bindingId,
						projectId: h.input.projectId,
						revisionId: h.input.revisionId,
						revisionDigest: h.input.revisionDigest,
					}, signal),
				).toEqual(h.receipt)
				expect(await h.allocations.allocate(h.input, signal)).toEqual(h.receipt)
				expect(h.native.calls.filter(call => call.method !== 'GET')).toEqual(originalCalls.filter(call => call.method !== 'GET'))
				h.setTemplates(JSON.stringify([{ ...h.template, maxTrustedServices: 16, maxExecutionServices: 12 }]))
				expect(await h.allocations.allocate(h.input, signal)).toEqual(h.receipt)
				expect(await h.allocations.resolveProxyArtifactBinding(lookup, signal)).toEqual(h.proxyArtifactBinding)
				const sourceRow = await h.sourceDatabase.prepare('SELECT state, receipt FROM source_mutation_intents WHERE operation_id = ?')
					.bind(h.input.operationId).first<{ state: string; receipt: string }>()
				expect(sourceRow?.state).toBe('complete')
				expect(sourceRow?.receipt).toContain(h.receipt.trustedServiceId)
				const controlRow = await h.controlDatabase.prepare('SELECT identity_json, state FROM runtime_allocation_admissions WHERE operation_id = ?')
					.bind(h.input.operationId).first<{ identity_json: string; state: string }>()
				expect(controlRow?.state).toBe('completed')
				expect(controlRow?.identity_json).toContain(h.proxyArtifactBinding.proxyHostname)
				expect(controlRow?.identity_json).not.toContain(h.receipt.trustedServiceId)
				for (
					const changed of [{ ...lookup, appId: 'foreign' }, { ...lookup, allocationSha256: 'f'.repeat(64) }, {
						...lookup,
						revisionDigest: 'f'.repeat(64),
					}, { ...lookup, proxyArtifactBinding: { ...lookup.proxyArtifactBinding, proxyHostname: 'foreign' } }]
				) {
					await expect(h.allocations.resolveProxyArtifactBinding(changed, signal)).rejects.toMatchObject({ httpStatus: 404 })
				}
				await expect(h.allocations.allocate({ ...h.input, operationId: uuidv7() }, signal)).rejects.toMatchObject({ httpStatus: 409 })
				h.setTemplates('[]')
				await expect(h.allocations.resolveProxyArtifactBinding(lookup, signal)).rejects.toThrow()
				expect(h.native.calls.filter(call => call.method !== 'GET')).toEqual(originalCalls.filter(call => call.method !== 'GET'))
			} finally {
				await h.close()
			}
		})

		test('private compiler read authenticates before composition and refuses retargeting and corrupt original custody', async () => {
			const h = await initializeControlRuntimeAllocationFixture({ ...identity(), backend })
			try {
				const caller = {
					key: 'separate-private-runtime-preview-key-'.repeat(2),
					bindingId: h.input.bindingId,
					appId: h.template.appId,
					env: h.template.env,
				}
				let compositions = 0
				const handler = createRuntimeAllocationHttp({
					callers: [caller],
					forbiddenKeys: [],
					hostedBindings: () => JSON.stringify([h.hosted]),
					allocations: async () => {
						compositions++
						return h.allocations
					},
				})
				const lookup = {
					bindingId: h.input.bindingId,
					operationId: h.input.operationId,
					revisionId: h.input.revisionId,
					revisionDigest: h.input.revisionDigest,
					appId: h.template.appId,
					env: h.template.env,
					allocationSha256: zeropsRuntimeAllocationSha256(h.receipt),
					proxyArtifactBinding: h.proxyArtifactBinding,
				}
				const request = (key: string, input: unknown) =>
					new Request('http://control/private/runtime-preview/proxy-artifact-binding', {
						method: 'POST',
						headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
						body: JSON.stringify(input),
					})
				expect((await handler.fetch(request('foreign-private-runtime-key-'.repeat(2), {}))).status).toBe(401)
				expect(compositions).toBe(0)
				const response = await handler.fetch(request(caller.key, lookup))
				expect(response.status).toBe(200)
				expect(await response.json()).toMatchObject({ result: h.proxyArtifactBinding })
				expect(
					(await handler.fetch(request(caller.key, { ...lookup, proxyArtifactBinding: { ...h.proxyArtifactBinding, namespaceId: 'foreign' } }))).status,
				).toBe(404)
				const row = await h.controlDatabase.prepare('SELECT identity_json FROM runtime_allocation_admissions WHERE operation_id = ?')
					.bind(h.input.operationId).first<{ identity_json: string }>()
				if (row === null) throw new Error('missing original allocation admission')
				await h.controlDatabase.prepare('UPDATE runtime_allocation_admissions SET identity_json = ? WHERE operation_id = ?')
					.bind(row.identity_json.replace('"proxyHostname":"proxy"', '"proxyHostname":"foreign"'), h.input.operationId).run()
				expect((await handler.fetch(request(caller.key, lookup))).status).toBe(409)
			} finally {
				await h.close()
			}
		})
	})
}
