import { join } from 'node:path'
import { sha256 } from '../persistence/contracts'
import type { RepositoryFile } from '../templates/contracts'

export function emittedZeropsStartupFixtureSource(input: {
	readonly compiledFiles: readonly RepositoryFile[]
	readonly modelFiles: readonly RepositoryFile[]
}): string {
	const descriptor = input.compiledFiles.find(file => file.path === 'zerops.yaml')
	if (!descriptor) throw new Error('Compiled startup descriptor unavailable')
	const root = join(import.meta.dir, '../../../..')
	return `import { uuidv7 } from '@fabrika/auth-core'
import { canonicalJson } from '@fabrika/data-core'
import { parseZeropsTrustedStartupManifest, ZEROPS_TRUSTED_STARTUP_MANIFEST_PATH } from '@fabrika/provider-zerops/trusted-startup'
import { createHarness, TestSqlDatabase } from ${JSON.stringify(join(root, 'packages/iam/src/__tests__/helpers/harness'))}
import { oauthFixture } from ${JSON.stringify(join(root, 'packages/iam/src/__tests__/helpers/oauth'))}
import { createIamRpc } from ${JSON.stringify(join(root, 'packages/iam/src/rpc'))}
import { handleRpcHttp } from ${JSON.stringify(join(root, 'packages/iam/src/rpc-http'))}
import { handleDataAuthorityHttp } from ${JSON.stringify(join(root, 'packages/iam/src/data-authority-http'))}
import { handleDataAuthorityInspectionHttp } from ${JSON.stringify(join(root, 'packages/iam/src/data-authority-inspection-http'))}
import { createIamDataAuthorityProvisioningRpc, createIamDataAuthorityInspectionRpc } from ${
		JSON.stringify(join(root, 'packages/iam/src/data-authority-provisioning'))
	}
import { binding, candidatePlacement, candidateProbe, definition, issuer, dataIamRegistrationId, generatedOrigin, dataEndpoint, privateCandidateHost } from './.fabrika/runtime/config'
assert.ok(candidatePlacement && candidateProbe && privateCandidateHost)
const action = definition.actions.find(action => action.id === candidateProbe.health.actionId)
assert.ok(action)
const iamHarness = createHarness()
const fixture = await oauthFixture(iamHarness.repositories)
fixture.env.DB = new TestSqlDatabase(iamHarness.sqlite)
fixture.env.ISSUER = issuer
fixture.env.ENVIRONMENT = 'preview'
const signingKeys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
fixture.env.FABRIKA_IAM_SIGNING_KEYS = JSON.stringify([{ ...await crypto.subtle.exportKey('jwk', signingKeys.privateKey), kid: 'startup-test-key' }])
const provisioner = { registrationId: 'startup-provisioner', secret: 'private-provisioner-key-'.repeat(3) }
const inspector = { registrationId: 'startup-exact-reader', secret: process.env.FABRIKA_DATA_INSPECTION_KEY }
const publishedSource = candidateProbe.inspectionInput.publishedSource
const source = candidateProbe.inspectionInput.source
fixture.env.DATA_AUTHORITY_CONFIG = JSON.stringify([{ registrationId: dataIamRegistrationId, secret: process.env.FABRIKA_DATA_IAM_KEY,
	appId: binding.appId, environment: binding.environment, sources: [source], targets: [], integrations: [], maxDispatchSeconds: 300, maxDispatchAttempts: 1 }])
fixture.env.DATA_AUTHORITY_PROVISIONING_CONFIG = JSON.stringify([{ ...provisioner, dataRegistrationId: dataIamRegistrationId,
	appId: binding.appId, environment: binding.environment, publishedSource, constraintsDigest: binding.constraintsDigest,
	sources: [source], permissions: [{ action: action.permission, scope: null }], inspectionRegistrationIds: [inspector.registrationId] }])
fixture.env.DATA_AUTHORITY_INSPECTION_CONFIG = JSON.stringify([{ ...inspector, targets: [], provisioningRegistrationIds: [provisioner.registrationId] }])
fixture.env.FABRIKA_IAM_PROVISIONING_KEY = 'px_operator-startup-issuance-only-private-key'
const audits: Promise<unknown>[] = []
const iam = createIamRpc(fixture.env, { waitUntil: task => { audits.push(task) } })
const issued = await iam.issueKey({ credential: fixture.env.FABRIKA_IAM_PROVISIONING_KEY, requestId: uuidv7(), app: binding.appId,
	service: { label: 'Sealed candidate read probe', permissions: [action.permission], scope: null }, expiresAt: Math.floor(Date.now() / 1000) + 300 })
assert.ok(issued.ok)
process.env.FABRIKA_PROBE_SOURCE_KEY = issued.token
const provision = createIamDataAuthorityProvisioningRpc(fixture.env)
assert.ok((await provision.enrollTarget(provisioner, { requestId: uuidv7(), dataRegistrationId: dataIamRegistrationId, publishedSource,
	target: candidateProbe.inspectionInput.target, permissions: [{ action: action.permission, scope: null }], metadata: { actionModelDigest: await digest(canonicalJson(definition)) } })).ok)
assert.ok((await provision.enrollInspectionTarget(provisioner, { requestId: uuidv7(), inspectionRegistrationId: inspector.registrationId,
	exactInput: candidateProbe.inspectionInput })).ok)
assert.ok(inspector.secret)
const inspected = await createIamDataAuthorityInspectionRpc(fixture.env).inspectEnrollment({ registrationId: inspector.registrationId, secret: inspector.secret }, candidateProbe.inspectionInput)
assert.ok(inspected.ok)
const { enrollmentKey: _key, publishedSource: _published, source: _source, ...enrollment } = inspected.enrollment
async function digest(text: string) { return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))), byte => byte.toString(16).padStart(2, '0')).join('') }
const installed = parseZeropsTrustedStartupManifest({ formatVersion: 1, attemptId: uuidv7(),
	candidate: { ...candidatePlacement, sourceIdentity: { kind: 'preview', revisionId: binding.revisionId,
	compilationDigest: ${JSON.stringify(sha256(JSON.stringify(input.compiledFiles)))}, preparedArtifactSha256: ${
		JSON.stringify(sha256(JSON.stringify(input.modelFiles)))
	} },
	sourceDescriptorSha256: ${
		JSON.stringify(sha256(descriptor.content))
	}, trustedVersionId: 'native-trusted-version', generatedVersionId: 'native-generated-version' },
	kernel: { datasetId: binding.datasetId, revisionId: binding.revisionId, generation: binding.generation, executionFence: binding.executionFence,
	definitionDigest: await digest(canonicalJson(definition)) }, enrollment,
	inspection: { registrationId: inspector.registrationId, input: candidateProbe.inspectionInput }, health: candidateProbe.health })
`
}
