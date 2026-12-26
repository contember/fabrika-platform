// What IAM says it does, read over its real admin RPC with the provisioning key (ADR-0104): the IAM of this release names
// each feature, and one of an earlier release answers the same method without them.

import { initRpc } from '@fabrika/app'
import { dispatchRpcRequest } from '@fabrika/app/service'
import { IAM_FEATURES } from '@fabrika/iam-contract'
import { unusedDatabase } from '@fabrika/platform/testing'
import { expect, test } from 'bun:test'
import { createHarness as createIamHarness, TEST_SIGNING_KEYS } from '../../../iam/src/__tests__/helpers/harness'
import { createIamApp } from '../../../iam/src/app'
import { BUN_PASSWORD_HASHING } from '../../../iam/src/node/password-hashing'
import { iamFeatures } from '../iam-features'
import { iamSchemaDeps } from '../services'

const ORIGIN = 'https://iam.example.test'
const PROVISIONING_KEY = 'px_provisioning-key-of-the-features-suite'
const signal = () => new AbortController().signal

test('this release names every feature to the provisioning key, and nothing to another', async () => {
	const { repositories } = createIamHarness()
	const read = (provisioningKey: string) =>
		iamFeatures({
			origin: ORIGIN,
			provisioningKey,
			fetch: async (input, init) =>
				await createIamApp().fetch(new Request(input, init), {
					DB: unusedDatabase,
					REPOSITORIES: repositories,
					PASSWORD_HASHING: BUN_PASSWORD_HASHING,
					HUMAN_EMAIL_DOMAINS: '[]',
					HUMAN_EMAILS: '[]',
					IAM_BOOTSTRAP_ADMINS: '[]',
					ENVIRONMENT: 'stage',
					ISSUER: ORIGIN,
					FABRIKA_IAM_SIGNING_KEYS: TEST_SIGNING_KEYS,
					FABRIKA_IAM_PROVISIONING_KEY: PROVISIONING_KEY,
					OIDC_ISSUER: 'https://idp.test',
					OIDC_CLIENT_ID: 'client',
					OIDC_CLIENT_SECRET: 'secret',
					OIDC_SCOPES: '',
					OIDC_REQUIRE_VERIFIED_EMAIL: 'true',
				}, { waitUntil() {} }),
		}).read(signal())
	expect(await read(PROVISIONING_KEY)).toEqual([...IAM_FEATURES])
	expect(read('px_another-key')).rejects.toThrow()
})

test('an earlier release answers without the field, which is no feature', async () => {
	const t = initRpc<Record<string, never>>()
	const router = t.router({
		me: t.procedure.query(() => ({ id: 'provisioning-admin', type: 'service', label: 'provisioning-admin', permissions: [] })),
	})
	const port = iamFeatures({
		origin: ORIGIN,
		provisioningKey: PROVISIONING_KEY,
		fetch: (input, init) => dispatchRpcRequest({ router, ctx: {}, request: new Request(input, init) }),
	})
	expect(await port.read(signal())).toEqual([])
})

test('a Control without its provisioning key cannot ask, which is no yes', async () => {
	const { iamFeatures: port } = iamSchemaDeps({ FABRIKA_IAM_ISSUER: ORIGIN })
	expect(port?.read(signal())).rejects.toThrow('holds no FABRIKA_IAM_PROVISIONING_KEY')
	expect(iamSchemaDeps({})).toEqual({})
})
