import { HttpIamDataAuthorityProvisioningRpc } from '@fabrika/auth'
import { bindingSchema, canonicalJson, compileDefinitionInstall } from '@fabrika/data-core'
import type { SqlDatabase } from '@fabrika/platform'
import { describe, expect, test } from 'bun:test'
import { TrustedCompiler } from '../../../builder-hosted-spike/src/trusted-compiler'
import { trustedCompilerFixture } from '../../../builder-hosted-spike/src/trusted-compiler.test'
import { createHarness as createIamHarness, TestSqlDatabase } from '../../../iam/src/__tests__/helpers/harness'
import { oauthFixture } from '../../../iam/src/__tests__/helpers/oauth'
import { createPostgres as createIamPostgres } from '../../../iam/src/__tests__/helpers/postgres'
import { createIamDataAuthorityRpc } from '../../../iam/src/data-authority'
import { handleDataAuthorityProvisioningHttp } from '../../../iam/src/data-authority-provisioning-http'
import { createIamRepositories } from '../../../iam/src/db'
import { buildServices } from '../../../iam/src/services'
import { mintToken } from '../../../iam/src/tokens'
import { createControlRepositories } from '../db'
import { deliveryRegistrationIdentity } from '../delivery-registration'
import { deliveryEvidenceSha256 } from '../delivery-revision-evidence'
import { createRevisionProvisioner } from '../revision-provisioning'
import { createHarness } from './helpers/harness'
import { createPostgres, hasPostgres } from './helpers/postgres'

for (const backend of ['sqlite', 'postgres']) {
	describe.skipIf(backend === 'postgres' && !hasPostgres)(`authoritative compiler to Control to IAM to dataset on ${backend}`, () => {
		test('the stored revision, compiled dataset, enrollment and installed model have one exact identity', async () => {
			const builder = await trustedCompilerFixture('cloudflare', 'Equipment')
			const control: { db: SqlDatabase; close(): Promise<void> } = backend === 'postgres' ? await createPostgres('compiled_control') : (() => {
				const h = createHarness()
				return { db: h.d1, close: async () => h.sqlite.close() }
			})()
			const iam = backend === 'postgres' ? await createIamPostgres('compiled_iam') : (() => {
				const h = createIamHarness()
				return { db: new TestSqlDatabase(h.sqlite), close: async () => h.sqlite.close() }
			})()
			let server: ReturnType<typeof Bun.serve> | undefined
			try {
				const repositories = createControlRepositories(control.db)
				const { binding, source } = builder.registration
				const { appId, environment } = binding.application
				await repositories.registry.createApp({
					id: appId,
					repoUrl: `github.com/${source.owner}/${source.repository}`,
					githubInstallationId: source.installationId,
				})
				await repositories.registry.upsertAppEnv({
					appId,
					env: environment,
					provider: 'cloudflare',
					namespaceId: null,
					providerTargetJson: '{"provider":"cloudflare","version":1,"payload":{}}',
					providerArtifactJson: '{"provider":"cloudflare","version":1,"payload":{}}',
				})
				const registration = await deliveryRegistrationIdentity(repositories, appId, environment)
				const compiler = new TrustedCompiler({
					store: builder.store,
					organizationId: binding.organizationId,
					registrations: [{ ...builder.registration, registration }],
				})
				const evidence = await compiler.compileEvidence({ ...builder.input, registration })
				const config = evidence.compiledFiles.find(file => file.path === '.fabrika/runtime/config.ts')
				const bindingJson = config?.content.match(/^export const binding:.*? = (.+)$/m)?.[1]
				if (bindingJson === undefined) throw new Error('Compiled data binding missing')
				const dataBinding = bindingSchema.parse(JSON.parse(bindingJson))
				const f = await oauthFixture(createIamRepositories(iam.db))
				f.env.DB = iam.db
				const permissions = [{ action: 'records.read', scope: null }]
				await f.repositories.grants.createGrant({ principalId: f.principal.id, app: appId, permissions: ['records.read'] })
				const caller = { registrationId: 'compiler-control', secret: 'private-compiler-control-provisioning-key' }
				const dataCaller = { registrationId: binding.dataRegistrationId, secret: 'private-trusted-data-invocation-key' }
				f.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{
					...dataCaller,
					appId,
					environment,
					sources: [{ app: appId, audience: appId }],
					targets: [],
					integrations: [],
					maxDispatchSeconds: 600,
					maxDispatchAttempts: 3,
				}])
				f.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{
					...caller,
					dataRegistrationId: binding.dataRegistrationId,
					appId,
					environment,
					constraintsDigest: binding.dataConstraintsDigest,
					publishedSource: { sourceBindingId: binding.sourceBindingId, registrationSha256: registration.sha256 },
					sources: [{ app: appId, audience: appId }],
					permissions,
				}])
				server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: request => handleDataAuthorityProvisioningHttp(request, f.env) })
				const provisioner = createRevisionProvisioner({
					repositories,
					iam: new HttpIamDataAuthorityProvisioningRpc({ origin: server.url.origin }),
					caller,
					hostedBindings: () => JSON.stringify([{ bindingId: binding.id, registration, source }]),
					dataBindings: () =>
						JSON.stringify([{
							bindingId: binding.id,
							sourceBindingId: binding.sourceBindingId,
							dataRegistrationId: binding.dataRegistrationId,
							constraintsDigest: binding.dataConstraintsDigest,
							permissions,
						}]),
				})
				const receipt = await provisioner.enrollRevision({
					bindingId: binding.id,
					revisionId: evidence.revision.id,
					revisionDigest: evidence.revision.digest,
					datasetId: dataBinding.datasetId,
					modelDigest: await deliveryEvidenceSha256(canonicalJson(builder.definition)),
					revision: evidence.revision,
				})
				const install = await compileDefinitionInstall({
					definition: builder.definition,
					dialect: backend === 'postgres' ? 'postgres' : 'sqlite',
					datasetId: receipt.datasetId,
					revisionId: receipt.revisionId,
					generation: receipt.revisionDigest,
					executionFence: dataBinding.executionFence,
				})
				await control.db.batch(install.statements.map(statement => control.db.prepare(statement.text).bind(...statement.values)))
				expect(install.definitionDigest).toBe(receipt.modelDigest)
				const installed = await control.db.prepare('SELECT dataset_id, revision_id, definition_digest FROM data_definitions')
					.first<{ dataset_id: string; revision_id: string; definition_digest: string }>()
				expect(installed).toEqual({
					dataset_id: dataBinding.datasetId,
					revision_id: evidence.revision.id,
					definition_digest: receipt.modelDigest,
				})
				expect(receipt.registration).toEqual(registration)
				expect(receipt.revisionDigest).toBe(builder.revision.digest)
				expect(receipt.constraintsDigest).toBe(dataBinding.constraintsDigest)
				const minted =
					(await mintToken(buildServices(f.env), f.env, { app: appId, session: f.sessionToken, requestId: 'compiled-model-identity' })).result
				if (!minted.ok) throw new Error('Missing actual source identity')
				const target = receipt.targets[0]?.target
				if (target === undefined) throw new Error('Missing exact model action target')
				const established = await createIamDataAuthorityRpc(f.env).establish(dataCaller, {
					requestId: 'compiled-model-invocation',
					sourceApp: appId,
					sourceAudience: appId,
					sourceJwt: minted.token,
					target,
				})
				expect(established.ok).toBe(true)
				expect(JSON.stringify((await control.db.prepare('SELECT * FROM delivery_revision_enrollments').all()).results)).not.toContain(minted.token)
			} finally {
				await server?.stop(true)
				builder.sqlite.close()
				await control.close()
				await iam.close()
			}
		})
	})
}
