// The test kit signs a person's affiliation into their token as IAM does (ADR-0105), so what an application withholds
// from external people is withheld in its tests too. A caller is `internal` unless a test says otherwise.

import { defineApp, defineVocabulary } from '@fabrika/app/contract'
import { serve } from '@fabrika/app/implement'
import { testKit } from '@fabrika/app/testing'
import { type AccessTokenClaims, isExternalPerson, parseAccessClaims } from '@fabrika/auth-core'
import { expect, test } from 'bun:test'
import { decodeJwt } from 'jose'

const app = defineApp(defineVocabulary({
	app: 'partners',
	dimensions: { org: {} },
	actions: { 'org.read': 'Read a partner organization', 'org.manage': "Manage a partner organization's people" },
	roles: {
		partner: { grants: ['org.read'], member: { scope: 'org', assignableBy: ['staff'] }, external: true },
		staff: { grants: ['org.read', 'org.manage'] },
	},
}))
const contract = app.contract((c) => ({ web: c.spa('/', { dir: 'dist', access: { member: true } }), health: c.health('/healthz') }))

test('a token of the kit says whether its person is external', async () => {
	const claims: AccessTokenClaims[] = []
	const kit = testKit(serve(contract, { database: null }), {
		assets: {
			serve: (_mount, request) => {
				const read = parseAccessClaims(decodeJwt(request.headers.get('X-Fabrika-Token') ?? ''))
				if (read !== null) claims.push(read)
				return Promise.resolve(new Response('ok'))
			},
		},
	})
	const partner = [{ role: 'partner', scope: { type: 'org', value: 'acme' } }] as const
	await kit.browser(kit.testCaller([{ role: 'staff' }]))('/')
	await kit.browser(kit.testCaller(partner, { affiliation: 'internal' }))('/')
	await kit.browser(kit.testCaller(partner, { affiliation: 'external' }))('/')
	expect(claims.map((read) => [read.aff, isExternalPerson(read)])).toEqual([['internal', false], ['internal', false], ['external', true]])
})
