import { finalizeZeropsRuntimePlacement } from '@fabrika/provider-zerops'
import { expect, test } from 'bun:test'
import { hasPostgres, postgresUrl, skipReason } from '../../../platform-node/src/__tests__/helpers/postgres'
import { parseZeropsAuthorityInspectionInput } from '../authority-inspection'
import { createSourceRuntime } from '../config'
import { parseZeropsCheckedCompilationReadRequest } from '../prepared-artifact'
import { HttpZeropsPreparedArtifactClient } from '../prepared-transport'
import type { ZeropsPublishedRuntimeRegistration } from '../published-runtime'
import { HttpZeropsRuntimeAllocationInventoryClient } from '../recorded-allocation-transport'
import { preparedFixture } from './prepared-artifact.test'

if (!hasPostgres) console.warn(`prepared-runtime-postgres.test.ts ${skipReason}`)

test.skipIf(!hasPostgres)(
	'default Source startup constructs real SQL/S3 broker and private read clients from operator environment alone',
	async () => {
		const h = await preparedFixture({ backend: 'postgres' })
		const objects = new Map<string, Uint8Array>(), calls: string[] = []
		const checkedKey = 'operator-checked-compilation-key-'.repeat(2), controlKey = 'operator-control-read-key-'.repeat(2)
		const publishedKey = 'operator-published-custody-key-'.repeat(2), commitSha = 'c'.repeat(40)
		let publishedRegistration: ZeropsPublishedRuntimeRegistration | undefined
		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const path = new URL(request.url).pathname
				calls.push(`${request.method} ${path}`)
				if (path === '/private/checked-compilation') {
					expect(request.headers.get('authorization')).toBe(`Bearer ${checkedKey}`)
					const read = parseZeropsCheckedCompilationReadRequest(await request.json())
					const { checkId, ...admission } = read
					expect(admission).toEqual(h.request)
					if (checkId !== undefined) expect(checkId).toBe(h.check.id)
					return Response.json({ result: await h.checkedCompilation(read) })
				}
				if (path === '/private/runtime-preview/allocation') {
					expect(request.headers.get('authorization')).toBe(`Bearer ${controlKey}`)
					expect(await request.json()).toEqual({
						bindingId: h.h.registration.binding.id,
						operationId: h.request.allocationId,
						revisionId: h.request.revisionId,
						revisionDigest: h.request.revisionDigest,
					})
					return Response.json({
						result: await h.allocationCustody.allocations.read({
							bindingId: h.h.registration.binding.id,
							operationId: h.request.allocationId,
							revisionId: h.request.revisionId,
							revisionDigest: h.request.revisionDigest,
						}, request.signal),
					})
				}
				if (path === '/private/runtime-preview/published-registration') {
					expect(request.headers.get('authorization')).toBe(`Bearer ${publishedKey}`)
					expect(await request.json()).toEqual({ sourceIdentity: { kind: 'published', commitSha }, allocationSha256: h.request.allocationSha256 })
					if (!publishedRegistration) throw new Error('Published custody unavailable')
					return Response.json({
						result: {
							...publishedRegistration,
							registration: { ...publishedRegistration.registration, schema: publishedRegistration.registration.schema ?? null },
						},
					})
				}
				if (path.startsWith('/prepared/zerops/prepared/')) {
					expect(request.headers.get('authorization')).toStartWith('AWS4-HMAC-SHA256 ')
					if (request.method === 'PUT') {
						objects.set(path, new Uint8Array(await request.arrayBuffer()))
						return new Response(null)
					}
					const bytes = objects.get(path)
					if (!bytes) return new Response(null, { status: 404 })
					return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), {
						headers: { 'content-length': String(bytes.byteLength), 'content-type': 'application/json', etag: '"prepared-object"' },
					})
				}
				throw new Error('Unexpected production Source upstream')
			},
		})
		let runtime: Awaited<ReturnType<typeof createSourceRuntime>> | undefined
		try {
			if (!postgresUrl) throw new Error('PostgreSQL URL missing')
			const row = await h.db.prepare('SELECT current_schema() AS schema').first<{ schema: string }>()
			if (!row) throw new Error('Isolated Source schema missing')
			const databaseUrl = new URL(postgresUrl)
			databaseUrl.searchParams.set('options', `-c search_path=${row.schema}`)
			const origin = server.url.origin
			const placementFile = (await h.checkedCompilation()).compiledFiles.find(file => file.path === '.fabrika/placement.json')
			if (!placementFile) throw new Error('Checked placement metadata unavailable')
			const placementMetadata: unknown = JSON.parse(placementFile.content)
			if (typeof placementMetadata !== 'object' || placementMetadata === null || !('authorityInspection' in placementMetadata)) {
				throw new Error('Checked inspection metadata unavailable')
			}
			const inspection = parseZeropsAuthorityInspectionInput(placementMetadata.authorityInspection)
			const env = {
				FABRIKA_SOURCE_RPC_KEY: 'separate-source-mutation-key-'.repeat(2),
				FABRIKA_SOURCE_DATABASE_URL: databaseUrl.href,
				FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY: 'separate-source-prepared-key-'.repeat(2),
				FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY: 'separate-source-inventory-key-'.repeat(2),
				FABRIKA_SOURCE_RUNTIME_ALLOCATION_BINDINGS: JSON.stringify([{
					bindingId: h.h.registration.binding.id,
					appId: h.request.appId,
					env: h.request.env,
					repository: h.allocation.request.repository,
					trustedProjectId: h.allocation.request.trustedProjectId,
					executionProjectId: h.allocation.request.executionProjectId,
				}]),
				FABRIKA_ZEROPS_ACCESS_TOKEN: 'private-source-native-token',
				FABRIKA_SOURCE_CHECKED_COMPILATION_URL: origin,
				FABRIKA_SOURCE_CHECKED_COMPILATION_KEY: checkedKey,
				FABRIKA_SOURCE_RUNTIME_PREVIEW_URL: origin,
				FABRIKA_SOURCE_RUNTIME_PREVIEW_KEY: controlKey,
				FABRIKA_SOURCE_PUBLISHED_RUNTIME_URL: origin,
				FABRIKA_SOURCE_PUBLISHED_RUNTIME_KEY: publishedKey,
				FABRIKA_SOURCE_PREPARED_S3_BUCKET: 'prepared',
				FABRIKA_SOURCE_PREPARED_S3_ENDPOINT: origin,
				FABRIKA_SOURCE_PREPARED_S3_ACCESS_KEY_ID: 'prepared-storage-access',
				FABRIKA_SOURCE_PREPARED_S3_SECRET_ACCESS_KEY: 'prepared-storage-secret',
				FABRIKA_SOURCE_PREPARED_BINDINGS: JSON.stringify([{
					appId: h.request.appId,
					env: h.request.env,
					bindingId: h.h.registration.binding.id,
					trustedProjectId: h.allocation.request.trustedProjectId,
				}]),
				FABRIKA_SOURCE_IAM_INSPECTION_URL: origin,
				FABRIKA_SOURCE_IAM_INSPECTION_BINDINGS: JSON.stringify([{
					appId: h.request.appId,
					env: h.request.env,
					registrationId: 'operator-iam-inspection',
					secret: 'separate-iam-inspection-secret-'.repeat(2),
					dataRegistrationId: inspection.dataRegistrationId,
					sourceBindingId: inspection.publishedSource.sourceBindingId,
					registrationSha256: inspection.publishedSource.registrationSha256,
					sourceApp: inspection.source.app,
					sourceAudience: inspection.source.audience,
				}]),
			}
			runtime = await createSourceRuntime({ env })
			const root = runtime
			const client = new HttpZeropsPreparedArtifactClient({
				baseUrl: 'http://source',
				provisioningKey: env.FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY,
				fetch: (input, init) => root.service.fetch(new Request(input, init)),
			})
			const receipt = await client.prepare(h.request, new AbortController().signal)
			const inventory = new HttpZeropsRuntimeAllocationInventoryClient({
				baseUrl: 'http://source',
				readKey: env.FABRIKA_SOURCE_RUNTIME_ALLOCATION_INVENTORY_KEY,
				fetch: (input, init) => root.service.fetch(new Request(input, init)),
			})
			expect((await inventory.readExecutionInventory({ bindingId: h.h.registration.binding.id }, new AbortController().signal)).services).toEqual([{
				allocationId: h.request.allocationId,
				allocationSha256: h.request.allocationSha256,
				revisionId: h.request.revisionId,
				serviceId: h.allocation.generatedServiceId,
				hostname: h.allocation.request.roles.generated,
				dataOrigin: h.allocation.dataOrigin,
			}])
			expect(receipt.request).toEqual(h.request)
			publishedRegistration = {
				registration: {
					...(await client.resolveDataRegistration(receipt.sourceIdentity, h.request.allocationSha256, new AbortController().signal)),
					placement: finalizeZeropsRuntimePlacement(h.allocation, { commitSha, sourceDescriptorSha256: receipt.descriptorSha256 }),
					privateSourceBinding: { connectionId: 'source-connection', installationId: 42 },
				},
				manifest: h.evidence.manifest,
				sourceGeneration: h.request.compilationDigest,
				preparedSourceIdentity: receipt.sourceIdentity,
			}
			expect(objects.size).toBe(1)
			expect(await client.resolvePublishedBinding({ kind: 'published', commitSha }, h.request.allocationSha256, new AbortController().signal))
				.toEqual(publishedRegistration.registration.placement)
			expect(await client.resolveAuthorityInspection({ kind: 'published', commitSha }, h.request.allocationSha256, new AbortController().signal))
				.toEqual(inspection)
			expect(await client.resolveTrustedEnvironment({ kind: 'published', commitSha }, h.request.allocationSha256, new AbortController().signal))
				.toEqual(await client.resolveTrustedEnvironment(receipt.sourceIdentity, h.request.allocationSha256, new AbortController().signal))
			await runtime.close()
			runtime = await createSourceRuntime({ env })
			const restarted = runtime
			const reopened = new HttpZeropsPreparedArtifactClient({
				baseUrl: 'http://source',
				provisioningKey: env.FABRIKA_SOURCE_PREPARED_ARTIFACT_KEY,
				fetch: (input, init) => restarted.service.fetch(new Request(input, init)),
			})
			expect(await reopened.inspect(h.request, new AbortController().signal)).toEqual({ state: 'completed', receipt })
			expect(calls.filter(call => call.startsWith('PUT '))).toHaveLength(1)
			expect(calls.every(call => !call.includes('github.com'))).toBe(true)
		} finally {
			await runtime?.close()
			await server.stop(true)
			await h.close()
		}
	},
)
