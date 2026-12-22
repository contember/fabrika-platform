// A relay's external token issuers (ADR-0100 "Issuers") in the contract: what `buildArtifact` writes for them, every
// declaration it refuses, the canonical form and digest of a relay with and without them and of an issuer with and
// without `keysUnavailable`, and every hand-edited artifact the parser refuses.

import {
	buildArtifact,
	compileContract,
	contractArtifactSchema,
	ContractError,
	describeContract,
	parseContractArtifact,
	parseEncodedArtifact,
	RELAY_ISSUER_LIMITS,
	type RelayMountDeclaration,
} from '@fabrika/app/contract'
import {
	canonicalArtifactJson,
	type ContractArtifact,
	contractDigest,
	encodeArtifact,
	type RelayIssuerArtifact,
	type SchemaShape,
} from '@fabrika/auth-core'
import { tablePolicies } from '@fabrika/db/tables'
import { describe, expect, test } from 'bun:test'
import { z } from 'zod/v4'
import { app } from './kit-fixture/src/app-kit'
import { tables } from './kit-fixture/src/db/tables'
import { deals } from './kit-fixture/src/deals/endpoints'
import { Bearer, Grant } from './kit-fixture/src/relay'
import { shared } from './kit-fixture/src/shared'

const policies = tablePolicies(tables)
const check = app.step({ input: Bearer, output: Grant }).handle(() => ({ allowed: true, key: null }))
const answer = () => new Response(null)

const trusting = app.relay('/deploys', {
	methods: ['POST'],
	actions: ['crm.read'],
	steps: { check },
	issuers: {
		ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' },
		edge: { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['RS256', 'ES256'], maxAgeMs: 3_600_000 },
	},
}).handle(answer)
const plain = app.relay('/deploys', { methods: ['POST'], actions: ['crm.read'], steps: { check } }).handle(answer)
const refusing = app.relay('/deploys', {
	methods: ['POST'],
	actions: ['crm.read'],
	steps: { check },
	issuers: {
		ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks', keysUnavailable: 'refuse' },
		edge: { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['RS256', 'ES256'], maxAgeMs: 3_600_000 },
	},
}).handle(answer)

const trustingContract = app.contract((c) => ({ api: c.rpc('/api', { deals }), shared, deploys: trusting }))
const plainContract = app.contract((c) => ({ api: c.rpc('/api', { deals }), shared, deploys: plain }))
const artifact = compileContract(trustingContract, tables)
const refusingArtifact = compileContract(app.contract((c) => ({ api: c.rpc('/api', { deals }), shared, deploys: refusing })), tables)

function described(): RelayMountDeclaration<SchemaShape> {
	const relay = describeContract(trustingContract).mounts['deploys']
	if (relay?.kind !== 'relay') throw new Error('the contract mounts its relay as deploys')
	return relay
}

function refusals(issuers: unknown, unknownOptions: readonly string[] = []): readonly string[] {
	const declaration = describeContract(trustingContract)
	const relay = { ...described(), issuers, unknownOptions }
	try {
		buildArtifact({ ...declaration, mounts: { ...declaration.mounts, deploys: relay } }, policies)
	} catch (error) {
		if (error instanceof ContractError) return error.problems
		throw error
	}
	return []
}

const CI = { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' }

describe('a relay compiles its issuers into its mount', () => {
	test('each by name: its exact iss, its key set, its algorithms sorted (RS256 by default) and its oldest iat (10 min by default)', () => {
		expect(artifact.mounts['deploys']).toMatchObject({
			issuers: {
				ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks', algorithms: ['RS256'], maxAgeMs: 600_000 },
				edge: { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['ES256', 'RS256'], maxAgeMs: 3_600_000 },
			},
		})
	})

	test('the canonical form sorts the algorithms, so their order is no change', () => {
		const reordered = app.relay('/deploys', {
			methods: ['POST'],
			actions: ['crm.read'],
			steps: { check },
			issuers: {
				ci: { issuer: 'https://token.ci.example', jwks: 'https://token.ci.example/.well-known/jwks' },
				edge: { issuer: 'https://edge.example/oidc', jwks: 'https://keys.edge.example/jwks.json', algorithms: ['ES256', 'RS256'], maxAgeMs: 3_600_000 },
			},
		}).handle(answer)
		const other = compileContract(app.contract((c) => ({ api: c.rpc('/api', { deals }), shared, deploys: reordered })), tables)
		expect(canonicalArtifactJson(other)).toBe(canonicalArtifactJson(artifact))
		expect(canonicalArtifactJson(artifact)).toContain('"algorithms":["ES256","RS256"]')
	})

	test('a relay without issuers has no issuers key, and its canonical form and digest are the ones before issuers', () => {
		const without = compileContract(plainContract, tables)
		const mount = without.mounts['deploys']
		expect(mount === undefined ? [] : Object.keys(mount).sort()).toEqual(['kind', 'methods', 'prefix', 'steps', 'timeoutMs'])
		expect(canonicalArtifactJson(without)).not.toContain('issuers')
		const relay = artifact.mounts['deploys']
		if (relay?.kind !== 'relay') throw new Error('the contract mounts its relay as deploys')
		const { issuers: _issuers, ...rest } = relay
		const stripped: ContractArtifact = { ...artifact, mounts: { ...artifact.mounts, deploys: rest } }
		expect(contractDigest(stripped)).toBe(contractDigest(without))
		expect(contractDigest(artifact)).not.toBe(contractDigest(without))
	})

	test('the artifact and its shared encoding parse back unchanged', () => {
		expect(parseContractArtifact(JSON.parse(JSON.stringify(artifact)))).toEqual(artifact)
		expect(parseEncodedArtifact(JSON.parse(JSON.stringify(encodeArtifact(artifact))))).toEqual(artifact)
	})
})

/**
 * The canonical text of this file's `trusting` relay mount, built on the commit before `keysUnavailable` existed: its
 * issuers as written, and the whole mount as a SHA-256. Only the mount is pinned, because the rest of the artifact is
 * the shared kit fixture's, which unrelated changes move.
 */
const BASE_ISSUERS_CANONICAL = '{"ci":{"algorithms":["RS256"],"issuer":"https://token.ci.example","jwks":"https://token.ci.example/.well-known/jwks",'
	+ '"maxAgeMs":600000},"edge":{"algorithms":["ES256","RS256"],"issuer":"https://edge.example/oidc","jwks":"https://keys.edge.example/jwks.json",'
	+ '"maxAgeMs":3600000}}'
const BASE_MOUNT_CANONICAL_SHA256 = '9654c4545dfb2a58fa100b9e9e918be600fb4b304050aac763677e646fb22ccf'

describe("an issuer's keysUnavailable in the artifact", () => {
	const issuersOf = (compiled: ContractArtifact) => {
		const relay = compiled.mounts['deploys']
		if (relay?.kind !== 'relay' || relay.issuers === undefined) throw new Error('the contract mounts its relay with issuers as deploys')
		return relay.issuers
	}
	const issuerOf = (compiled: ContractArtifact, name: string): RelayIssuerArtifact => {
		const issuer = issuersOf(compiled)[name]
		if (issuer === undefined) throw new Error(`the relay declares no issuer ${name}`)
		return issuer
	}

	test("is written only where declared: 'refuse'", () => {
		expect(issuerOf(refusingArtifact, 'ci')).toEqual({
			issuer: 'https://token.ci.example',
			jwks: 'https://token.ci.example/.well-known/jwks',
			algorithms: ['RS256'],
			maxAgeMs: 600_000,
			keysUnavailable: 'refuse',
		})
		expect(Object.keys(issuerOf(refusingArtifact, 'edge')).sort()).toEqual(['algorithms', 'issuer', 'jwks', 'maxAgeMs'])
		expect(canonicalArtifactJson(refusingArtifact)).toContain('"keysUnavailable":"refuse"')
	})

	test('an issuer without it is the issuer before it, canonical form and digest included', () => {
		expect(Object.keys(issuerOf(artifact, 'ci')).sort()).toEqual(['algorithms', 'issuer', 'jwks', 'maxAgeMs'])
		expect(canonicalArtifactJson(artifact)).not.toContain('keysUnavailable')
		const relay = refusingArtifact.mounts['deploys']
		if (relay?.kind !== 'relay') throw new Error('the contract mounts its relay as deploys')
		const { keysUnavailable: _, ...ci } = issuerOf(refusingArtifact, 'ci')
		const stripped: ContractArtifact = {
			...refusingArtifact,
			mounts: { ...refusingArtifact.mounts, deploys: { ...relay, issuers: { ...issuersOf(refusingArtifact), ci } } },
		}
		expect(canonicalArtifactJson(stripped)).toBe(canonicalArtifactJson(artifact))
		expect(contractDigest(stripped)).toBe(contractDigest(artifact))
		expect(contractDigest(refusingArtifact)).not.toBe(contractDigest(artifact))
	})

	test('the relay mount of an artifact without it is, byte for byte, the one built before the field existed', () => {
		const mount = z.looseObject({ mounts: z.record(z.string(), z.unknown()) }).parse(JSON.parse(canonicalArtifactJson(artifact))).mounts['deploys']
		const { issuers } = z.looseObject({ issuers: z.unknown() }).parse(mount)
		expect(JSON.stringify(issuers)).toBe(BASE_ISSUERS_CANONICAL)
		expect(new Bun.CryptoHasher('sha256').update(JSON.stringify(mount)).digest('hex')).toBe(BASE_MOUNT_CANONICAL_SHA256)
	})

	test('the artifact and its shared encoding parse back with it', () => {
		expect(parseContractArtifact(JSON.parse(JSON.stringify(refusingArtifact)))).toEqual(refusingArtifact)
		expect(parseEncodedArtifact(JSON.parse(JSON.stringify(encodeArtifact(refusingArtifact))))).toEqual(refusingArtifact)
	})
})

describe('buildArtifact refuses an issuer it cannot verify', () => {
	test('the described relay builds', () => {
		expect(refusals(described().issuers)).toEqual([])
	})

	test.each<[string, unknown, string]>([
		['issuers that are no object', ['ci'], "mount 'deploys': issuers is not an object"],
		['issuers that name none', {}, "mount 'deploys': declares issuers and names none"],
		[
			'more issuers than a relay trusts',
			Object.fromEntries(Array.from({ length: RELAY_ISSUER_LIMITS.maxIssuers + 1 }, (_, index) => [`i${index}`, CI])),
			"mount 'deploys': declares 5 issuers, and a relay trusts at most 4",
		],
		['a name a step could not have', { 'ci-prod': CI }, "mount 'deploys' issuer 'ci-prod': is not an issuer name"],
		['an issuer that is no object', { ci: 'https://token.ci.example' }, "mount 'deploys' issuer 'ci': is not an object"],
		['no issuer URL', { ci: { jwks: CI.jwks } }, "mount 'deploys' issuer 'ci': issuer is not a string"],
		[
			'an http issuer',
			{ ci: { ...CI, issuer: 'http://token.ci.example' } },
			`mount 'deploys' issuer 'ci': issuer "http://token.ci.example" is not an 'https:' URL`,
		],
		[
			'an http key set',
			{ ci: { ...CI, jwks: 'http://token.ci.example/jwks' } },
			`mount 'deploys' issuer 'ci': jwks "http://token.ci.example/jwks" is not an 'https:' URL`,
		],
		['a relative key set', { ci: { ...CI, jwks: '/jwks' } }, `mount 'deploys' issuer 'ci': jwks "/jwks" is not an absolute URL`],
		[
			'an issuer with a query',
			{ ci: { ...CI, issuer: 'https://token.ci.example?tenant=a' } },
			`mount 'deploys' issuer 'ci': issuer "https://token.ci.example?tenant=a" carries a query`,
		],
		[
			'a key set with credentials',
			{ ci: { ...CI, jwks: 'https://user:pass@token.ci.example/jwks' } },
			`mount 'deploys' issuer 'ci': jwks "https://user:pass@token.ci.example/jwks" carries credentials`,
		],
		['a key set with a fragment', { ci: { ...CI, jwks: 'https://token.ci.example/jwks#keys' } }, 'carries a fragment'],
		['an issuer with a space', { ci: { ...CI, issuer: 'https://token.ci.example/a b' } }, 'is not a URL of at most 2048 printable characters'],
		[
			'an algorithm outside the closed list',
			{ ci: { ...CI, algorithms: ['HS256'] } },
			`mount 'deploys' issuer 'ci': "HS256" is not an algorithm an issuer may sign with`,
		],
		['none', { ci: { ...CI, algorithms: ['none'] } }, `"none" is not an algorithm an issuer may sign with`],
		['no algorithm', { ci: { ...CI, algorithms: [] } }, "mount 'deploys' issuer 'ci': algorithms is not a non-empty list"],
		['an algorithm twice', { ci: { ...CI, algorithms: ['RS256', 'RS256'] } }, "mount 'deploys' issuer 'ci': algorithms lists 'RS256' twice"],
		['a maxAgeMs of 0', { ci: { ...CI, maxAgeMs: 0 } }, "mount 'deploys' issuer 'ci': maxAgeMs 0 is not a whole number of ms from 1 to 3600000"],
		['a maxAgeMs over an hour', { ci: { ...CI, maxAgeMs: 3_600_001 } }, "mount 'deploys' issuer 'ci': maxAgeMs 3600001 is not a whole number of ms"],
		['a field no issuer has', { ci: { ...CI, audience: 'https://deploys.example' } }, "mount 'deploys' issuer 'ci': 'audience' is not a field here"],
		[
			'a keysUnavailable other than refuse',
			{ ci: { ...CI, keysUnavailable: 'grace' } },
			`mount 'deploys' issuer 'ci': keysUnavailable "grace" is not a policy (allowed: keysUnavailable: 'refuse', or none)`,
		],
		[
			'a keysUnavailable that is no string',
			{ ci: { ...CI, keysUnavailable: true } },
			"mount 'deploys' issuer 'ci': keysUnavailable true is not a policy",
		],
	])('%s', (_, issuers, problem) => {
		const found = refusals(issuers)
		expect(found.some((text) => text.includes(problem))).toBe(true)
	})

	test('an option of the relay it does not take, as a misspelt issuers', () => {
		expect(refusals(undefined, ['issuer'])).toContain(
			"mount 'deploys': 'issuer' is not an option of app.relay (allowed: methods, actions, steps, limits, issuers)",
		)
	})
})

const withIssuers = (issuers: unknown): unknown => ({
	...artifact,
	mounts: { ...artifact.mounts, deploys: { ...artifact.mounts['deploys'], issuers } },
})

function parses(value: unknown): boolean {
	return contractArtifactSchema.safeParse(JSON.parse(JSON.stringify(value))).success
}

describe('the artifact parser admits exactly the issuers buildArtifact writes', () => {
	const ci = { issuer: CI.issuer, jwks: CI.jwks, algorithms: ['RS256'], maxAgeMs: 600_000 }

	test('one issuer as the build writes it parses, with keysUnavailable or without', () => {
		expect(parses(withIssuers({ ci }))).toBe(true)
		expect(parses(withIssuers({ ci: { ...ci, keysUnavailable: 'refuse' } }))).toBe(true)
	})

	test.each<[string, unknown]>([
		['an empty record', {}],
		['five issuers', Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`i${index}`, ci]))],
		['an unknown key', { ci: { ...ci, audience: 'x' } }],
		['a missing maxAgeMs', { ci: { issuer: ci.issuer, jwks: ci.jwks, algorithms: ['RS256'] } }],
		['an algorithm outside the list', { ci: { ...ci, algorithms: ['HS256'] } }],
		['no algorithm', { ci: { ...ci, algorithms: [] } }],
		['an algorithm twice', { ci: { ...ci, algorithms: ['RS256', 'RS256'] } }],
		['an http key set', { ci: { ...ci, jwks: 'http://token.ci.example/jwks' } }],
		['an issuer with a query', { ci: { ...ci, issuer: 'https://token.ci.example?x=1' } }],
		['a maxAgeMs over an hour', { ci: { ...ci, maxAgeMs: 3_600_001 } }],
		['a keysUnavailable other than refuse', { ci: { ...ci, keysUnavailable: 'grace' } }],
		['a keysUnavailable of null', { ci: { ...ci, keysUnavailable: null } }],
		['a name no step could have', { 'ci-prod': ci }],
	])('refuses %s', (_, issuers) => {
		expect(parses(withIssuers(issuers))).toBe(false)
	})
})
