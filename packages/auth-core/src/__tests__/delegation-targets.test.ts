import { expect, test } from 'bun:test'
import { isCimdClientId, parseDownstreamDelegationGrants } from '../authentication'
import { parseDelegateAccessInput } from '../delegation'
import { type DownstreamDelegationGrant, fitsDownstreamDelegationGrant, parseDelegationTargets, permitsDelegationTarget } from '../delegation-targets'
import { buildResourceAccessClaims, parseAccessClaims, parseResourceAccessClaims } from '../token'

const action = 'builder.deploy'
const targets = [{ action, target: { appId: 'A', env: 'stage' } }, { action, target: { appId: 'B', env: 'prod' } }]
const ceiling: DownstreamDelegationGrant = {
	app: 'control',
	resource: 'https://control.test/builder',
	targets,
	permissions: [{ action, scope: { type: 'app', value: 'A' } }, { action, scope: { type: 'app', value: 'B' } }],
}

test('target tuples do not turn A/stage and B/prod into A/prod or B/stage', () => {
	expect(parseDelegationTargets(targets)).toEqual(targets)
	expect(permitsDelegationTarget(targets, action, { appId: 'A', env: 'stage' })).toBe(true)
	expect(permitsDelegationTarget(targets, action, { appId: 'B', env: 'prod' })).toBe(true)
	expect(permitsDelegationTarget(targets, action, { appId: 'A', env: 'prod' })).toBe(false)
	expect(permitsDelegationTarget(targets, action, { appId: 'B', env: 'stage' })).toBe(false)
	expect(permitsDelegationTarget(targets, 'builder.merge', { appId: 'A', env: 'stage' })).toBe(false)
	for (
		const entries of [
			[],
			[{ action, target: { appId: 'A' } }],
			[{ action, target: { appId: '*', env: 'stage' } }],
			[{ action: 'builder.*', target: { appId: 'A', env: 'stage' } }],
			[targets[0], targets[0]],
		]
	) expect(parseDelegationTargets(entries)).toBeNull()
	const input = {
		sourceApp: 'builder',
		credential: 'jwt',
		targetApp: 'control',
		resource: ceiling.resource,
		permissions: ceiling.permissions,
		targets,
		requestId: 'r',
	}
	expect(parseDelegateAccessInput(input)).toEqual(input)
	expect(parseDelegateAccessInput({ ...input, targets: undefined })).toBeNull()
})

test('OAuth consent ceiling binds downstream audience, native permission and complete target pair', () => {
	expect(parseDownstreamDelegationGrants([ceiling])).toEqual([ceiling])
	expect(fitsDownstreamDelegationGrant(ceiling, [ceiling])).toBe(true)
	expect(fitsDownstreamDelegationGrant({ ...ceiling, targets: [{ action, target: { appId: 'A', env: 'prod' } }] }, [ceiling])).toBe(false)
	expect(fitsDownstreamDelegationGrant({ ...ceiling, resource: 'https://control.test/other' }, [ceiling])).toBe(false)
	expect(fitsDownstreamDelegationGrant(ceiling, [])).toBe(false)
	const claims = buildResourceAccessClaims({
		iss: 'https://iam.test',
		app: ceiling.app,
		resource: ceiling.resource,
		subject: 'user-1',
		type: 'user',
		label: null,
		permissions: ceiling.permissions.map((permission) => ({ ...permission, source: 'grant' })),
		issuedAt: 100,
		expiresAt: 400,
		clientId: 'https://client.test:443/metadata.json',
		scopes: ['builder.deploy'],
		tokenId: 'unique-token-1',
		authentication: {
			kind: 'delegation',
			delegationId: 'd',
			sourceApp: 'builder',
			targets,
			source: { kind: 'oauth', clientId: 'https://client.test:443/metadata.json', grantId: 'g', scopes: ['builder.deploy'], downstream: [ceiling] },
		},
	})
	expect(parseResourceAccessClaims(claims)).toEqual(claims)
	if (claims.authentication.kind !== 'delegation') throw new Error('expected delegation')
	expect(parseAccessClaims({ ...claims, authentication: { ...claims.authentication, targets: [{ action, target: { appId: 'A', env: 'prod' } }] } }))
		.toBeNull()
	expect(parseAccessClaims({ ...claims, client_id: 'https://client.test/metadata.json' })).toBeNull()
	expect(parseAccessClaims({ ...claims, scope: 'builder.read' })).toBeNull()
	expect(parseAccessClaims({ ...claims, jti: undefined })).toBeNull()
})

test('CIMD validation retains exact identifiers including default ports and applies dedicated component rules', () => {
	for (const value of ['https://client.test:443/metadata.json', 'https://CLIENT.test/metadata.json', 'https://client.test/metadata.json?v=1']) {
		expect(isCimdClientId(value)).toBe(true)
	}
	for (
		const value of [
			'https://client.test',
			'http://localhost/metadata.json',
			'https://user@client.test/metadata.json',
			'https://client.test/metadata.json#',
			'https://client.test/a/../metadata.json',
			'https://client.test/a/%2e%2e/metadata.json',
			'https://client.test/a/./metadata.json',
		]
	) expect(isCimdClientId(value)).toBe(false)
})
